-- WAH investment-module removal
-- BACK UP your database first. This permanently deletes investment records,
-- payment/withdrawal/audit rows, investment plans, and investment-only routines.
begin;

drop function if exists public.confirm_daraja_investment_payment(text, text, text);
drop function if exists public.set_investment_withdrawal_status(uuid, text, text);
drop function if exists public.create_pending_investment(uuid, uuid, numeric, numeric, numeric, numeric, integer, numeric, numeric, text);

drop table if exists public.investment_withdrawals cascade;
drop table if exists public.investment_payments cascade;
drop table if exists public.investment_audit_logs cascade;
drop table if exists public.investments cascade;
drop table if exists public.investment_plans cascade;

-- Remove the optional investment foreign-key column from the shared M-PESA
-- transaction ledger. Other Daraja transaction records are preserved.
alter table if exists public.mpesa_transactions
  drop column if exists investment_id;

commit;
