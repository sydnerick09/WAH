-- ─────────────────────────────────────────────────────────────────────────────
-- WAH Investment Programme (KES) — Supabase migration
-- Run ONCE in Supabase → SQL Editor. Safe to re-run.
--
-- Prerequisites (already part of the site): public.users, public.mpesa_transactions
-- (db/mpesa-tables.sql) and public.admin_actions (db/admin-tables.sql).
--
-- What it does
--   1. Retires the old USD investment tables by RENAMING them to *_legacy_usd
--      (nothing is deleted) and drops the old, unused investment functions.
--   2. Creates investments, investment_payments, investment_withdrawals and
--      investment_audit_logs, with foreign keys, unique references/receipts,
--      CHECK constraints, indexes and Row Level Security.
--   3. Creates the atomic state-transition functions used by the API routes:
--        inv_confirm_payment, inv_fail_payment, inv_request_withdrawal,
--        inv_admin_process_withdrawal, inv_mature_investments,
--        inv_expire_stale_payments.
--
-- NOTE ON RLS: this site uses its own signed-token login (the `users` table),
-- not Supabase Auth, so every database call goes through the server API with the
-- service-role key (which bypasses RLS). RLS is therefore enabled as a safety
-- net: the public anon key has NO access, and a logged-in Supabase JWT (if you
-- ever issue one with sub = users.id) can only SELECT its own rows.
-- ─────────────────────────────────────────────────────────────────────────────

begin;

-- 1. Retire the legacy USD investment tables (rename, never drop) ─────────────
drop function if exists public.confirm_daraja_investment_payment(text, text, text);
drop function if exists public.set_investment_withdrawal_status(uuid, text, text);
drop function if exists public.create_pending_investment(uuid, uuid, numeric, numeric, numeric, numeric, integer, numeric, numeric, text);

do $$
declare
  r record;
begin
  for r in
    select * from (values
      ('investments',            'investment_reference'),
      ('investment_payments',    'payment_reference'),
      ('investment_withdrawals', 'withdrawal_amount'),
      ('investment_audit_logs',  'event')
    ) as t(tbl, marker)
  loop
    if to_regclass('public.' || r.tbl) is not null
       and not exists (
         select 1 from information_schema.columns
          where table_schema = 'public' and table_name = r.tbl and column_name = r.marker
       ) then
      execute format('alter table public.%I rename to %I', r.tbl, r.tbl || '_legacy_usd');
    end if;
  end loop;
end $$;

-- 2. Shared helper ───────────────────────────────────────────────────────────
create or replace function public.inv_touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- 3. investments ─────────────────────────────────────────────────────────────
create table if not exists public.investments (
  id                    uuid          not null default gen_random_uuid(),
  user_id               text          not null,
  package_name          text          not null,
  principal_amount      numeric(12,2) not null,
  annual_interest_rate  numeric(5,2)  not null,
  duration_months       integer       not null default 3,
  interest_amount       numeric(12,2) not null,
  maturity_amount       numeric(12,2) not null,
  currency              text          not null default 'KES',
  investment_reference  text          not null,
  payment_status        text          not null default 'pending',
  investment_status     text          not null default 'pending_payment',
  mpesa_phone           text,
  mpesa_receipt         text,
  checkout_request_id   text,
  created_at            timestamptz   not null default now(),
  payment_confirmed_at  timestamptz,
  maturity_date         timestamptz,
  updated_at            timestamptz   not null default now(),
  constraint investments_wah_pkey      primary key (id),
  constraint investments_wah_user_fk   foreign key (user_id) references public.users (id) on delete restrict,
  constraint investments_wah_pkg_chk   check (package_name in ('Starter','Intermediate','Pro','Executive')),
  constraint investments_wah_amt_chk   check (principal_amount between 2000 and 30000),
  constraint investments_wah_rate_chk  check (annual_interest_rate in (15,20,35,50)),
  constraint investments_wah_dur_chk   check (duration_months = 3),
  constraint investments_wah_math_chk  check (interest_amount >= 0 and maturity_amount = principal_amount + interest_amount),
  constraint investments_wah_cur_chk   check (currency = 'KES'),
  constraint investments_wah_pay_chk   check (payment_status in ('pending','successful','failed','cancelled')),
  constraint investments_wah_stat_chk  check (investment_status in
      ('pending_payment','active','matured','withdrawal_requested','completed','cancelled')),
  -- An investment can only be live once a verified M-PESA payment is recorded.
  constraint investments_wah_live_chk  check (
      investment_status in ('pending_payment','cancelled')
      or (payment_status = 'successful' and mpesa_receipt is not null
          and payment_confirmed_at is not null and maturity_date is not null))
);

create unique index if not exists inv_wah_ref_uq        on public.investments (investment_reference);
create unique index if not exists inv_wah_receipt_uq    on public.investments (mpesa_receipt) where mpesa_receipt is not null;
create unique index if not exists inv_wah_checkout_uq   on public.investments (checkout_request_id) where checkout_request_id is not null;
-- One unpaid investment per customer at a time (blocks duplicate STK prompts).
create unique index if not exists inv_wah_one_pending_uq on public.investments (user_id) where investment_status = 'pending_payment';
create index if not exists inv_wah_user_idx     on public.investments (user_id, created_at desc);
create index if not exists inv_wah_status_idx   on public.investments (investment_status);
create index if not exists inv_wah_maturity_idx on public.investments (maturity_date) where investment_status = 'active';
create index if not exists inv_wah_created_idx  on public.investments (created_at desc);

drop trigger if exists inv_wah_touch on public.investments;
create trigger inv_wah_touch before update on public.investments
  for each row execute function public.inv_touch_updated_at();

-- 4. investment_payments (investment-specific payment ledger) ─────────────────
-- The generic Daraja ledger (mpesa_transactions, purpose = 'investment') is still
-- written by the existing integration; this table adds the investment link,
-- reference, callback payload and review flags.
create table if not exists public.investment_payments (
  id                   uuid          not null default gen_random_uuid(),
  user_id              text          not null,
  investment_id        uuid          not null,
  payment_reference    text          not null,
  amount               numeric(12,2) not null,
  phone_number         text,
  checkout_request_id  text,
  merchant_request_id  text,
  mpesa_receipt        text,
  payment_status       text          not null default 'pending',
  result_code          text,
  result_desc          text,
  callback_data        jsonb,
  needs_review         boolean       not null default false,
  review_note          text,
  created_at           timestamptz   not null default now(),
  confirmed_at         timestamptz,
  updated_at           timestamptz   not null default now(),
  constraint investment_payments_wah_pkey    primary key (id),
  constraint investment_payments_wah_user_fk foreign key (user_id) references public.users (id) on delete restrict,
  constraint investment_payments_wah_inv_fk  foreign key (investment_id) references public.investments (id) on delete restrict,
  constraint investment_payments_wah_amt_chk check (amount > 0),
  constraint investment_payments_wah_st_chk  check (payment_status in ('pending','successful','failed','cancelled')),
  constraint investment_payments_wah_ok_chk  check (payment_status <> 'successful' or (mpesa_receipt is not null and confirmed_at is not null))
);

create unique index if not exists invpay_wah_ref_uq      on public.investment_payments (payment_reference);
create unique index if not exists invpay_wah_inv_uq      on public.investment_payments (investment_id);
create unique index if not exists invpay_wah_checkout_uq on public.investment_payments (checkout_request_id) where checkout_request_id is not null;
create unique index if not exists invpay_wah_receipt_uq  on public.investment_payments (mpesa_receipt) where mpesa_receipt is not null;
create index if not exists invpay_wah_user_idx    on public.investment_payments (user_id, created_at desc);
create index if not exists invpay_wah_status_idx  on public.investment_payments (payment_status, created_at);

drop trigger if exists invpay_wah_touch on public.investment_payments;
create trigger invpay_wah_touch before update on public.investment_payments
  for each row execute function public.inv_touch_updated_at();

-- 5. investment_withdrawals ──────────────────────────────────────────────────
create table if not exists public.investment_withdrawals (
  id                uuid          not null default gen_random_uuid(),
  investment_id     uuid          not null,
  user_id           text          not null,
  withdrawal_amount numeric(12,2) not null,
  withdrawal_fee    numeric(12,2) not null default 0,
  net_amount        numeric(12,2) not null,
  mpesa_phone       text,
  status            text          not null default 'pending_admin_approval',
  admin_id          text,
  admin_notes       text,
  payout_receipt    text,
  requested_at      timestamptz   not null default now(),
  approved_at       timestamptz,
  rejected_at       timestamptz,
  paid_at           timestamptz,
  updated_at        timestamptz   not null default now(),
  constraint investment_withdrawals_wah_pkey    primary key (id),
  constraint investment_withdrawals_wah_user_fk foreign key (user_id) references public.users (id) on delete restrict,
  constraint investment_withdrawals_wah_inv_fk  foreign key (investment_id) references public.investments (id) on delete restrict,
  constraint investment_withdrawals_wah_fee_chk check (withdrawal_fee = 0),
  constraint investment_withdrawals_wah_net_chk check (withdrawal_amount > 0 and net_amount = withdrawal_amount - withdrawal_fee),
  constraint investment_withdrawals_wah_st_chk  check (status in
      ('pending_admin_approval','approved','rejected','processing','paid')),
  -- A withdrawal can only be 'paid' with a payout receipt and a paid timestamp.
  constraint investment_withdrawals_wah_paid_chk check (status <> 'paid' or (payout_receipt is not null and paid_at is not null))
);

-- Only ONE live withdrawal per investment (a rejected one may be re-requested).
create unique index if not exists invwd_wah_one_live_uq on public.investment_withdrawals (investment_id)
  where status in ('pending_admin_approval','approved','processing','paid');
create unique index if not exists invwd_wah_receipt_uq  on public.investment_withdrawals (payout_receipt) where payout_receipt is not null;
create index if not exists invwd_wah_user_idx    on public.investment_withdrawals (user_id, requested_at desc);
create index if not exists invwd_wah_status_idx  on public.investment_withdrawals (status, requested_at desc);

drop trigger if exists invwd_wah_touch on public.investment_withdrawals;
create trigger invwd_wah_touch before update on public.investment_withdrawals
  for each row execute function public.inv_touch_updated_at();

-- 6. investment_audit_logs (append-only; deliberately no foreign keys) ─────────
create table if not exists public.investment_audit_logs (
  id             bigint generated by default as identity,
  event          text        not null,
  actor_type     text        not null default 'system',   -- customer | admin | safaricom | system
  actor_id       text,
  user_id        text,
  investment_id  uuid,
  withdrawal_id  uuid,
  details        jsonb       not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  constraint investment_audit_logs_wah_pkey primary key (id)
);
create index if not exists invaudit_wah_inv_idx     on public.investment_audit_logs (investment_id, created_at desc);
create index if not exists invaudit_wah_wd_idx      on public.investment_audit_logs (withdrawal_id, created_at desc);
create index if not exists invaudit_wah_created_idx on public.investment_audit_logs (created_at desc);

-- 7. Row Level Security ──────────────────────────────────────────────────────
alter table public.investments            enable row level security;
alter table public.investment_payments    enable row level security;
alter table public.investment_withdrawals enable row level security;
alter table public.investment_audit_logs  enable row level security;

revoke all on public.investments, public.investment_payments,
              public.investment_withdrawals, public.investment_audit_logs from anon;
revoke all on public.investments, public.investment_payments,
              public.investment_withdrawals, public.investment_audit_logs from authenticated;
grant select on public.investments, public.investment_payments, public.investment_withdrawals to authenticated;

drop policy if exists "inv own investments"  on public.investments;
create policy "inv own investments"  on public.investments
  for select to authenticated using (user_id = (auth.jwt() ->> 'sub'));
drop policy if exists "inv own payments"     on public.investment_payments;
create policy "inv own payments"     on public.investment_payments
  for select to authenticated using (user_id = (auth.jwt() ->> 'sub'));
drop policy if exists "inv own withdrawals"  on public.investment_withdrawals;
create policy "inv own withdrawals"  on public.investment_withdrawals
  for select to authenticated using (user_id = (auth.jwt() ->> 'sub'));
-- investment_audit_logs: RLS on, no policy → service role only.

-- 8. State-transition functions (SECURITY DEFINER, service role only) ─────────

-- 8a. Confirm a VERIFIED successful STK payment and activate the investment.
--     Atomic + idempotent. Never activates on a missing receipt or wrong amount.
create or replace function public.inv_confirm_payment(
  p_checkout_request_id text,
  p_receipt             text,
  p_paid_amount         numeric default null,
  p_callback            jsonb   default null,
  p_allow_recover       boolean default false,   -- admin reconcile only
  p_actor_type          text    default 'safaricom',
  p_actor_id            text    default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_pay     investment_payments%rowtype;
  v_inv     investments%rowtype;
  v_now     timestamptz := now();
  v_receipt text := upper(btrim(coalesce(p_receipt, '')));
begin
  select * into v_pay from investment_payments
   where checkout_request_id = p_checkout_request_id for update;
  if not found then
    return jsonb_build_object('status', 'unknown');
  end if;

  if v_pay.payment_status = 'successful' then
    return jsonb_build_object('status', 'duplicate', 'investment_id', v_pay.investment_id);
  end if;

  if v_receipt = '' then
    update investment_payments set needs_review = true,
           review_note = 'Success reported without an M-PESA receipt number.',
           callback_data = coalesce(p_callback, callback_data)
     where id = v_pay.id;
    insert into investment_audit_logs(event, actor_type, actor_id, user_id, investment_id, details)
      values ('payment_missing_receipt', p_actor_type, p_actor_id, v_pay.user_id, v_pay.investment_id,
              jsonb_build_object('checkout_request_id', p_checkout_request_id));
    return jsonb_build_object('status', 'missing_receipt');
  end if;

  if v_pay.payment_status <> 'pending' and not p_allow_recover then
    update investment_payments set needs_review = true,
           review_note = 'Verified success arrived after the payment was marked ' || v_pay.payment_status || '.',
           callback_data = coalesce(p_callback, callback_data)
     where id = v_pay.id;
    insert into investment_audit_logs(event, actor_type, actor_id, user_id, investment_id, details)
      values ('late_success_flagged', p_actor_type, p_actor_id, v_pay.user_id, v_pay.investment_id,
              jsonb_build_object('payment_status', v_pay.payment_status, 'receipt', v_receipt));
    return jsonb_build_object('status', 'not_pending', 'payment_status', v_pay.payment_status);
  end if;

  if p_paid_amount is not null and p_paid_amount <> v_pay.amount then
    update investment_payments set needs_review = true,
           review_note = 'Amount mismatch: expected ' || v_pay.amount || ', callback ' || p_paid_amount || '.',
           callback_data = coalesce(p_callback, callback_data)
     where id = v_pay.id;
    insert into investment_audit_logs(event, actor_type, actor_id, user_id, investment_id, details)
      values ('amount_mismatch', p_actor_type, p_actor_id, v_pay.user_id, v_pay.investment_id,
              jsonb_build_object('expected', v_pay.amount, 'received', p_paid_amount, 'receipt', v_receipt));
    return jsonb_build_object('status', 'amount_mismatch');
  end if;

  select * into v_inv from investments where id = v_pay.investment_id for update;
  if not found or v_inv.investment_status not in ('pending_payment', 'cancelled')
     or (v_inv.investment_status = 'cancelled' and not p_allow_recover) then
    update investment_payments set needs_review = true,
           review_note = 'Investment was not awaiting payment (status ' || coalesce(v_inv.investment_status, 'missing') || ').',
           callback_data = coalesce(p_callback, callback_data)
     where id = v_pay.id;
    return jsonb_build_object('status', 'investment_not_pending');
  end if;

  begin
    update investment_payments
       set payment_status = 'successful', mpesa_receipt = v_receipt, confirmed_at = v_now,
           result_code = '0', result_desc = 'Payment verified',
           callback_data = coalesce(p_callback, callback_data), needs_review = false, review_note = null
     where id = v_pay.id;

    update investments
       set payment_status = 'successful', investment_status = 'active', mpesa_receipt = v_receipt,
           payment_confirmed_at = v_now,
           maturity_date = v_now + make_interval(months => v_inv.duration_months)
     where id = v_inv.id;
  exception when unique_violation then
    -- The same receipt number is already attached to another record.
    update investment_payments set needs_review = true,
           review_note = 'Duplicate M-PESA receipt ' || v_receipt || ' already recorded.',
           callback_data = coalesce(p_callback, callback_data)
     where id = v_pay.id;
    insert into investment_audit_logs(event, actor_type, actor_id, user_id, investment_id, details)
      values ('duplicate_receipt', p_actor_type, p_actor_id, v_pay.user_id, v_pay.investment_id,
              jsonb_build_object('receipt', v_receipt));
    return jsonb_build_object('status', 'duplicate_receipt');
  end;

  insert into investment_audit_logs(event, actor_type, actor_id, user_id, investment_id, details)
    values ('payment_confirmed', p_actor_type, p_actor_id, v_pay.user_id, v_pay.investment_id,
            jsonb_build_object('receipt', v_receipt, 'amount', v_pay.amount,
                               'checkout_request_id', p_checkout_request_id,
                               'maturity_date', v_now + make_interval(months => v_inv.duration_months)));

  return jsonb_build_object('status', 'activated', 'investment_id', v_inv.id, 'user_id', v_pay.user_id,
                            'maturity_date', v_now + make_interval(months => v_inv.duration_months));
end $$;

-- 8b. Record a failed / cancelled STK payment. Never touches a successful one.
create or replace function public.inv_fail_payment(
  p_checkout_request_id text,
  p_status              text,        -- 'failed' | 'cancelled'
  p_result_code         text,
  p_result_desc         text,
  p_callback            jsonb default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_pay investment_payments%rowtype;
begin
  if p_status not in ('failed', 'cancelled') then
    return jsonb_build_object('status', 'bad_status');
  end if;

  select * into v_pay from investment_payments
   where checkout_request_id = p_checkout_request_id for update;
  if not found then
    return jsonb_build_object('status', 'unknown');
  end if;
  if v_pay.payment_status <> 'pending' then
    return jsonb_build_object('status', 'duplicate', 'payment_status', v_pay.payment_status);
  end if;

  update investment_payments
     set payment_status = p_status, result_code = p_result_code, result_desc = left(coalesce(p_result_desc, ''), 300),
         callback_data = coalesce(p_callback, callback_data)
   where id = v_pay.id;

  update investments
     set payment_status = p_status, investment_status = 'cancelled'
   where id = v_pay.investment_id and investment_status = 'pending_payment';

  insert into investment_audit_logs(event, actor_type, user_id, investment_id, details)
    values ('payment_' || p_status, 'safaricom', v_pay.user_id, v_pay.investment_id,
            jsonb_build_object('result_code', p_result_code, 'result_desc', left(coalesce(p_result_desc, ''), 200)));

  return jsonb_build_object('status', p_status, 'investment_id', v_pay.investment_id);
end $$;

-- 8c. Customer withdrawal request (matured investments only, one per investment).
create or replace function public.inv_request_withdrawal(
  p_user_id       text,
  p_investment_id uuid,
  p_phone         text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_inv investments%rowtype;
  v_wd  investment_withdrawals%rowtype;
begin
  select * into v_inv from investments
   where id = p_investment_id and user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_inv.payment_status <> 'successful' or v_inv.maturity_date is null then
    return jsonb_build_object('status', 'not_paid');
  end if;
  if v_inv.maturity_date > now() then
    return jsonb_build_object('status', 'not_matured', 'maturity_date', v_inv.maturity_date);
  end if;
  if v_inv.investment_status = 'active' then
    update investments set investment_status = 'matured' where id = v_inv.id;
    v_inv.investment_status := 'matured';
  end if;
  if v_inv.investment_status = 'withdrawal_requested' or exists (
       select 1 from investment_withdrawals
        where investment_id = v_inv.id and status in ('pending_admin_approval','approved','processing','paid')) then
    return jsonb_build_object('status', 'already_requested');
  end if;
  if v_inv.investment_status <> 'matured' then
    return jsonb_build_object('status', 'ineligible', 'investment_status', v_inv.investment_status);
  end if;

  begin
    insert into investment_withdrawals(investment_id, user_id, withdrawal_amount, withdrawal_fee, net_amount, mpesa_phone, status)
      values (v_inv.id, v_inv.user_id, v_inv.maturity_amount, 0, v_inv.maturity_amount, p_phone, 'pending_admin_approval')
      returning * into v_wd;
  exception when unique_violation then
    return jsonb_build_object('status', 'already_requested');
  end;

  update investments set investment_status = 'withdrawal_requested' where id = v_inv.id;

  insert into investment_audit_logs(event, actor_type, actor_id, user_id, investment_id, withdrawal_id, details)
    values ('withdrawal_requested', 'customer', p_user_id, p_user_id, v_inv.id, v_wd.id,
            jsonb_build_object('amount', v_wd.withdrawal_amount, 'phone', p_phone));

  return jsonb_build_object('status', 'requested', 'withdrawal_id', v_wd.id, 'amount', v_wd.withdrawal_amount);
end $$;

-- 8d. Administrator withdrawal state machine.
--     approve  : pending_admin_approval -> approved        (NOT paid)
--     reject   : pending_admin_approval | approved -> rejected (reason required)
--     processing: approved -> processing
--     mark_paid: approved | processing -> paid             (payout receipt required)
create or replace function public.inv_admin_process_withdrawal(
  p_withdrawal_id uuid,
  p_action        text,
  p_admin         text,
  p_notes         text default null,
  p_receipt       text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_wd      investment_withdrawals%rowtype;
  v_inv     investments%rowtype;
  v_now     timestamptz := now();
  v_notes   text := nullif(btrim(coalesce(p_notes, '')), '');
  v_receipt text := upper(btrim(coalesce(p_receipt, '')));
begin
  if p_action not in ('approve', 'reject', 'processing', 'mark_paid') then
    return jsonb_build_object('status', 'bad_action');
  end if;

  select * into v_wd from investment_withdrawals where id = p_withdrawal_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into v_inv from investments where id = v_wd.investment_id for update;

  if p_action = 'approve' then
    if v_wd.status <> 'pending_admin_approval' then
      return jsonb_build_object('status', 'invalid_transition', 'current', v_wd.status);
    end if;
    if v_inv.payment_status <> 'successful' or v_inv.maturity_date is null or v_inv.maturity_date > v_now then
      return jsonb_build_object('status', 'not_matured');
    end if;
    update investment_withdrawals
       set status = 'approved', admin_id = p_admin, approved_at = v_now,
           admin_notes = coalesce(v_notes, admin_notes)
     where id = v_wd.id;

  elsif p_action = 'reject' then
    if v_wd.status not in ('pending_admin_approval', 'approved') then
      return jsonb_build_object('status', 'invalid_transition', 'current', v_wd.status);
    end if;
    if v_notes is null then
      return jsonb_build_object('status', 'reason_required');
    end if;
    update investment_withdrawals
       set status = 'rejected', admin_id = p_admin, rejected_at = v_now, admin_notes = v_notes
     where id = v_wd.id;
    -- The investment returns to 'matured' so the customer can ask again.
    update investments set investment_status = 'matured'
     where id = v_inv.id and investment_status = 'withdrawal_requested';

  elsif p_action = 'processing' then
    if v_wd.status <> 'approved' then
      return jsonb_build_object('status', 'invalid_transition', 'current', v_wd.status);
    end if;
    update investment_withdrawals
       set status = 'processing', admin_id = p_admin, admin_notes = coalesce(v_notes, admin_notes)
     where id = v_wd.id;

  else -- mark_paid
    if v_wd.status not in ('approved', 'processing') then
      return jsonb_build_object('status', 'invalid_transition', 'current', v_wd.status);
    end if;
    if v_receipt !~ '^[A-Z0-9]{8,14}$' then
      return jsonb_build_object('status', 'receipt_required');
    end if;
    begin
      update investment_withdrawals
         set status = 'paid', admin_id = p_admin, paid_at = v_now, payout_receipt = v_receipt,
             admin_notes = coalesce(v_notes, admin_notes)
       where id = v_wd.id;
    exception when unique_violation then
      return jsonb_build_object('status', 'duplicate_receipt');
    end;
    update investments set investment_status = 'completed'
     where id = v_inv.id and investment_status in ('withdrawal_requested', 'matured');
  end if;

  insert into investment_audit_logs(event, actor_type, actor_id, user_id, investment_id, withdrawal_id, details)
    values ('withdrawal_' || p_action, 'admin', p_admin, v_wd.user_id, v_wd.investment_id, v_wd.id,
            jsonb_build_object('notes', v_notes, 'payout_receipt', nullif(v_receipt, ''),
                               'amount', v_wd.withdrawal_amount, 'previous_status', v_wd.status));

  return jsonb_build_object('status', 'ok', 'withdrawal', (select to_jsonb(w) from investment_withdrawals w where w.id = v_wd.id));
end $$;

-- 8e. Maturity sweep (active -> matured). Called by the cron route and lazily
--     by the API; idempotent.
create or replace function public.inv_mature_investments() returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_count integer;
begin
  with moved as (
    update investments set investment_status = 'matured'
     where investment_status = 'active' and payment_status = 'successful' and maturity_date <= now()
     returning id, user_id
  ), logged as (
    insert into investment_audit_logs(event, actor_type, user_id, investment_id, details)
      select 'investment_matured', 'system', user_id, id, '{}'::jsonb from moved
  )
  select count(*) into v_count from moved;
  return v_count;
end $$;

-- 8f. Expire payments that never completed (customer ignored the prompt and no
--     callback ever arrived). Payments flagged for review are never expired.
create or replace function public.inv_expire_stale_payments(p_hours integer default 48) returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_count integer;
begin
  with stale as (
    update investment_payments
       set payment_status = 'cancelled', result_desc = 'Expired: no payment confirmation received.'
     where payment_status = 'pending' and needs_review = false
       and created_at < now() - make_interval(hours => p_hours)
     returning id, user_id, investment_id, checkout_request_id
  ), inv as (
    update investments i set payment_status = 'cancelled', investment_status = 'cancelled'
      from stale s where i.id = s.investment_id and i.investment_status = 'pending_payment'
     returning i.id
  ), ledger as (
    update mpesa_transactions m set status = 'failed', result_desc = 'Investment payment expired', updated_at = now()
      from stale s where m.checkout_request_id = s.checkout_request_id and m.status = 'pending'
     returning m.id
  ), logged as (
    insert into investment_audit_logs(event, actor_type, user_id, investment_id, details)
      select 'payment_expired', 'system', user_id, investment_id, '{}'::jsonb from stale
  )
  select count(*) into v_count from stale;
  return v_count;
end $$;

-- 9. Lock the functions down to the server (service role) only ────────────────
revoke all on function public.inv_confirm_payment(text, text, numeric, jsonb, boolean, text, text) from public, anon, authenticated;
revoke all on function public.inv_fail_payment(text, text, text, text, jsonb)                      from public, anon, authenticated;
revoke all on function public.inv_request_withdrawal(text, uuid, text)                             from public, anon, authenticated;
revoke all on function public.inv_admin_process_withdrawal(uuid, text, text, text, text)           from public, anon, authenticated;
revoke all on function public.inv_mature_investments()                                             from public, anon, authenticated;
revoke all on function public.inv_expire_stale_payments(integer)                                   from public, anon, authenticated;

grant execute on function public.inv_confirm_payment(text, text, numeric, jsonb, boolean, text, text) to service_role;
grant execute on function public.inv_fail_payment(text, text, text, text, jsonb)                      to service_role;
grant execute on function public.inv_request_withdrawal(text, uuid, text)                             to service_role;
grant execute on function public.inv_admin_process_withdrawal(uuid, text, text, text, text)           to service_role;
grant execute on function public.inv_mature_investments()                                             to service_role;
grant execute on function public.inv_expire_stale_payments(integer)                                   to service_role;

commit;
