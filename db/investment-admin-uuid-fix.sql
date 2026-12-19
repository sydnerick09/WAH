-- GWENO investment/admin UUID and withdrawal RPC hardening.
-- Run after investment-system.sql and investment-daraja-upgrade.sql.
-- This migration is safe to re-run. It deliberately keeps the existing UUID
-- schema and rejects malformed IDs before PostgreSQL attempts a UUID cast.

create extension if not exists pgcrypto;

-- Ensure the columns used by the investment/payment/admin screens exist.
alter table public.investments
  add column if not exists currency text not null default 'USD',
  add column if not exists payment_currency text not null default 'KES',
  add column if not exists payment_amount_kes numeric(14,2),
  add column if not exists exchange_rate_usd_kes numeric(14,6),
  add column if not exists customer_phone text,
  add column if not exists updated_at timestamptz not null default now();

alter table public.investment_payments
  add column if not exists currency text not null default 'KES',
  add column if not exists phone text,
  add column if not exists merchant_request_id text,
  add column if not exists checkout_request_id text,
  add column if not exists mpesa_receipt text,
  add column if not exists customer_name text,
  add column if not exists customer_email text,
  add column if not exists updated_at timestamptz not null default now();

alter table public.investment_withdrawals
  add column if not exists completed_at timestamptz,
  add column if not exists payout_reference text;

create unique index if not exists investment_payments_checkout_uidx
  on public.investment_payments(checkout_request_id)
  where checkout_request_id is not null;
create unique index if not exists investment_payments_receipt_uidx
  on public.investment_payments(mpesa_receipt)
  where mpesa_receipt is not null;
create unique index if not exists investment_withdrawals_payout_reference_uidx
  on public.investment_withdrawals(payout_reference)
  where payout_reference is not null;

-- Drop the old UUID-only overload so PostgREST resolves the text argument
-- unambiguously. Invalid IDs return JSON instead of raising "invalid input
-- syntax for type uuid".
drop function if exists public.set_investment_withdrawal_status(uuid, text, text);
create or replace function public.set_investment_withdrawal_status(
  p_withdrawal_id text,
  p_status text,
  p_payout_reference text default null
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_id uuid;
  v_withdrawal public.investment_withdrawals%rowtype;
  v_now timestamptz := now();
  v_ref text := nullif(trim(p_payout_reference), '');
begin
  if coalesce(p_withdrawal_id, '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    return jsonb_build_object('success', false, 'reason', 'invalid_withdrawal_id');
  end if;
  v_id := p_withdrawal_id::uuid;
  if p_status not in ('processing', 'successful', 'failed', 'rejected') then
    return jsonb_build_object('success', false, 'reason', 'invalid_status');
  end if;
  if p_status = 'successful' and v_ref is null then
    return jsonb_build_object('success', false, 'reason', 'payout_reference_required');
  end if;

  select * into v_withdrawal from public.investment_withdrawals
   where id = v_id for update;
  if not found then return jsonb_build_object('success', false, 'reason', 'withdrawal_not_found'); end if;
  if v_withdrawal.status in ('successful', 'rejected') then
    return jsonb_build_object('success', false, 'reason', 'withdrawal_final');
  end if;

  update public.investment_withdrawals
     set status = p_status,
         payout_reference = case when p_status = 'successful' then v_ref else payout_reference end,
         completed_at = case when p_status = 'successful' then v_now else null end
   where id = v_id;

  if p_status = 'processing' then
    update public.investments set status = 'withdrawal_pending', updated_at = v_now
     where id = v_withdrawal.investment_id and status in ('matured', 'active');
    if not found then raise exception 'Investment is not eligible for withdrawal processing'; end if;
  elsif p_status = 'successful' then
    update public.investments set status = 'withdrawn', updated_at = v_now
     where id = v_withdrawal.investment_id and status = 'withdrawal_pending';
    if not found then raise exception 'Investment is not in withdrawal_pending state'; end if;
  else
    update public.investments set status = 'matured', updated_at = v_now
     where id = v_withdrawal.investment_id and status = 'withdrawal_pending';
    if not found then raise exception 'Investment is not in withdrawal_pending state'; end if;
  end if;

  insert into public.investment_audit_logs(investment_id, user_id, action, actor_id, details)
  values (v_withdrawal.investment_id, v_withdrawal.user_id,
          'withdrawal_' || p_status, 'admin', jsonb_build_object('payout_reference', v_ref));
  return jsonb_build_object('success', true);
end;
$$;
revoke all on function public.set_investment_withdrawal_status(text, text, text) from public, anon, authenticated;
grant execute on function public.set_investment_withdrawal_status(text, text, text) to service_role;

-- Defensive validation inside the reservation RPC too. This avoids implicit
-- UUID cast failures if an invalid client/user identifier reaches the API.
create or replace function public.create_pending_investment(
  p_user_id uuid, p_plan_id uuid, p_principal numeric, p_annual_rate numeric,
  p_interest numeric, p_maturity_amount numeric, p_duration_months integer,
  p_payment_amount_kes numeric, p_exchange_rate numeric, p_phone text
) returns jsonb language plpgsql security definer set search_path = public
as $$
declare v_investment public.investments%rowtype;
begin
  if p_user_id is null or p_plan_id is null then
    return jsonb_build_object('success', false, 'reason', 'missing_user_or_plan');
  end if;
  if p_principal < 20 or p_principal > 300 or p_payment_amount_kes <= 0 or p_exchange_rate <= 0 then
    return jsonb_build_object('success', false, 'reason', 'invalid_amount_or_exchange_rate');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  if exists (select 1 from public.investments where user_id = p_user_id
             and payment_status = 'pending' and status = 'pending_payment') then
    return jsonb_build_object('success', false, 'reason', 'pending_investment_exists');
  end if;
  insert into public.investments(user_id, plan_id, principal, annual_rate, expected_interest,
    maturity_amount, duration_months, payment_status, status, created_by_admin, currency,
    payment_currency, payment_amount_kes, exchange_rate_usd_kes, customer_phone)
  values (p_user_id, p_plan_id, p_principal, p_annual_rate, p_interest, p_maturity_amount,
    p_duration_months, 'pending', 'pending_payment', false, 'USD', 'KES',
    p_payment_amount_kes, p_exchange_rate, p_phone)
  returning * into v_investment;
  return jsonb_build_object('success', true, 'investment', to_jsonb(v_investment));
end;
$$;
revoke all on function public.create_pending_investment(uuid, uuid, numeric, numeric, numeric, integer, numeric, numeric, text) from public, anon, authenticated;
grant execute on function public.create_pending_investment(uuid, uuid, numeric, numeric, numeric, integer, numeric, numeric, text) to service_role;
