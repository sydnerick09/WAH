-- Investment Daraja / USD-KES extension. Additive and safe to rerun.
alter table public.mpesa_transactions
  add column if not exists investment_id uuid references public.investments(id);
create index if not exists mpesa_transactions_investment_idx
  on public.mpesa_transactions(investment_id);
alter table public.investments
  add column if not exists currency text not null default 'USD',
  add column if not exists payment_currency text not null default 'KES',
  add column if not exists payment_amount_kes numeric(14,2),
  add column if not exists exchange_rate_usd_kes numeric(14,6),
  add column if not exists customer_phone text;

alter table public.investment_payments
  add column if not exists currency text not null default 'KES',
  add column if not exists phone text,
  add column if not exists merchant_request_id text,
  add column if not exists checkout_request_id text,
  add column if not exists mpesa_receipt text,
  add column if not exists customer_name text,
  add column if not exists customer_email text;

create unique index if not exists investment_payments_checkout_uidx
  on public.investment_payments(checkout_request_id)
  where checkout_request_id is not null;
create unique index if not exists investment_payments_receipt_uidx
  on public.investment_payments(mpesa_receipt)
  where mpesa_receipt is not null;
create index if not exists investment_payments_investment_idx
  on public.investment_payments(investment_id, created_at desc);

-- Daraja callback calls this function through the service-role client. It is
-- transactional and idempotent: a checkout can activate only its own pending
-- investment, and only once, after a receipt has been returned by Safaricom.
create or replace function public.confirm_daraja_investment_payment(
  p_checkout_request_id text,
  p_receipt text,
  p_result_desc text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment investment_payments%rowtype;
  v_investment investments%rowtype;
  v_mpesa mpesa_transactions%rowtype;
  v_user users%rowtype;
  v_now timestamptz := now();
  v_receipt text := nullif(trim(p_receipt), '');
begin
  if p_checkout_request_id is null or v_receipt is null then
    return jsonb_build_object('success', false, 'reason', 'missing_checkout_or_receipt');
  end if;

  select * into v_payment
    from investment_payments
   where gateway_reference = p_checkout_request_id
      or checkout_request_id = p_checkout_request_id
   for update;

  if not found then
    -- Recovery path for the narrow race where Safaricom returns the callback
    -- after the STK request is accepted but before the payment-ledger insert.
    select * into v_mpesa from mpesa_transactions
     where checkout_request_id = p_checkout_request_id for update;
    if not found or v_mpesa.investment_id is null then
      return jsonb_build_object('success', false, 'reason', 'payment_not_found');
    end if;
    select * into v_investment from investments where id = v_mpesa.investment_id for update;
    if not found then
      return jsonb_build_object('success', false, 'reason', 'investment_not_found');
    end if;
    select * into v_user from users where id::text = v_mpesa.user_id limit 1;
    insert into investment_payments(
      investment_id, user_id, gateway, gateway_reference, checkout_request_id,
      merchant_request_id, amount, currency, phone, customer_name, customer_email,
      status, mpesa_receipt, gateway_response
    ) values (
      v_investment.id, v_investment.user_id, 'daraja_stk', p_checkout_request_id,
      p_checkout_request_id, v_mpesa.merchant_request_id, v_mpesa.amount, 'KES',
      v_mpesa.phone, v_user.full_name, v_user.email, 'pending', null,
      jsonb_build_object('recoveredFromMpesaLedger', true)
    ) returning * into v_payment;
  end if;

  select * into v_investment
    from investments
   where id = v_payment.investment_id
   for update;

  if not found then
    return jsonb_build_object('success', false, 'reason', 'investment_not_found');
  end if;

  if v_payment.status = 'successful' and v_investment.payment_status = 'paid' then
    return jsonb_build_object('success', true, 'already_processed', true);
  end if;

  if v_investment.payment_status <> 'pending' or v_investment.status <> 'pending_payment' then
    return jsonb_build_object('success', false, 'reason', 'investment_not_pending');
  end if;

  update investment_payments
     set status = 'successful',
         mpesa_receipt = v_receipt,
         gateway_response = coalesce(gateway_response, '{}'::jsonb)
           || jsonb_build_object('callbackDescription', coalesce(p_result_desc, 'Payment successful')),
         updated_at = v_now
   where id = v_payment.id;

  update investments
     set payment_status = 'paid',
         status = 'active',
         payment_method = 'M-PESA',
         payment_reference = v_receipt,
         investment_date = v_now,
         maturity_date = v_now + make_interval(months => v_investment.duration_months),
         updated_at = v_now
   where id = v_investment.id;

  insert into investment_audit_logs(investment_id, user_id, action, actor_id, details)
  values (v_investment.id, v_investment.user_id, 'daraja_payment_confirmed', 'daraja_callback',
          jsonb_build_object('checkoutRequestId', p_checkout_request_id, 'receipt', v_receipt));

  return jsonb_build_object('success', true, 'already_processed', false);
end;
$$;

revoke all on function public.confirm_daraja_investment_payment(text,text,text) from public, anon, authenticated;
grant execute on function public.confirm_daraja_investment_payment(text,text,text) to service_role;


-- Atomically transition a withdrawal and its investment so the two records
-- cannot diverge if an administrator action is retried or interrupted.
create or replace function public.set_investment_withdrawal_status(
  p_withdrawal_id uuid,
  p_status text,
  p_payout_reference text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_withdrawal investment_withdrawals%rowtype;
  v_now timestamptz := now();
  v_ref text := nullif(trim(p_payout_reference), '');
begin
  if p_status not in ('processing', 'successful', 'failed', 'rejected') then
    return jsonb_build_object('success', false, 'reason', 'invalid_status');
  end if;
  if p_status = 'successful' and v_ref is null then
    return jsonb_build_object('success', false, 'reason', 'payout_reference_required');
  end if;

  select * into v_withdrawal from investment_withdrawals
   where id = p_withdrawal_id for update;
  if not found then
    return jsonb_build_object('success', false, 'reason', 'withdrawal_not_found');
  end if;
  if v_withdrawal.status in ('successful', 'rejected') then
    return jsonb_build_object('success', false, 'reason', 'withdrawal_final');
  end if;

  update investment_withdrawals
     set status = p_status,
         payout_reference = case when p_status = 'successful' then v_ref else payout_reference end,
         completed_at = case when p_status = 'successful' then v_now else null end
   where id = p_withdrawal_id;

  if p_status = 'processing' then
    update investments set status = 'withdrawal_pending', updated_at = v_now
     where id = v_withdrawal.investment_id and status in ('matured', 'withdrawal_pending');
    if not found then raise exception 'Investment is not eligible for withdrawal processing'; end if;
  elsif p_status = 'successful' then
    update investments set status = 'withdrawn', updated_at = v_now
     where id = v_withdrawal.investment_id and status = 'withdrawal_pending';
    if not found then raise exception 'Investment is not in withdrawal_pending state'; end if;
  elsif p_status in ('failed', 'rejected') then
    update investments set status = 'matured', updated_at = v_now
     where id = v_withdrawal.investment_id and status = 'withdrawal_pending';
    if not found then raise exception 'Investment is not in withdrawal_pending state'; end if;
  end if;

  insert into investment_audit_logs(investment_id, user_id, action, actor_id, details)
  values (v_withdrawal.investment_id, v_withdrawal.user_id,
          'withdrawal_' || p_status, 'admin',
          jsonb_build_object('payout_reference', v_ref));

  return jsonb_build_object('success', true);
end;
$$;

revoke all on function public.set_investment_withdrawal_status(uuid,text,text) from public, anon, authenticated;
grant execute on function public.set_investment_withdrawal_status(uuid,text,text) to service_role;


-- Serialize investment reservations per client so concurrent double-clicks or
-- repeated requests cannot create two simultaneous unpaid investments.
create or replace function public.create_pending_investment(
  p_user_id uuid,
  p_plan_id uuid,
  p_principal numeric,
  p_annual_rate numeric,
  p_interest numeric,
  p_maturity_amount numeric,
  p_duration_months integer,
  p_payment_amount_kes numeric,
  p_exchange_rate numeric,
  p_phone text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_investment investments%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  if exists (
    select 1 from investments
     where user_id = p_user_id
       and payment_status = 'pending'
       and status = 'pending_payment'
  ) then
    return jsonb_build_object('success', false, 'reason', 'pending_investment_exists');
  end if;

  insert into investments(
    user_id, plan_id, principal, annual_rate, expected_interest, maturity_amount,
    duration_months, payment_status, status, created_by_admin, currency,
    payment_currency, payment_amount_kes, exchange_rate_usd_kes, customer_phone
  ) values (
    p_user_id, p_plan_id, p_principal, p_annual_rate, p_interest, p_maturity_amount,
    p_duration_months, 'pending', 'pending_payment', false, 'USD',
    'KES', p_payment_amount_kes, p_exchange_rate, p_phone
  ) returning * into v_investment;

  return jsonb_build_object('success', true, 'investment', to_jsonb(v_investment));
end;
$$;

revoke all on function public.create_pending_investment(uuid,uuid,numeric,numeric,numeric,numeric,integer,numeric,numeric,text)
  from public, anon, authenticated;
grant execute on function public.create_pending_investment(uuid,uuid,numeric,numeric,numeric,numeric,integer,numeric,numeric,text)
  to service_role;
