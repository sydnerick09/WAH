-- GWENO investment system: additive migration; does not replace existing tables.
create table if not exists public.investment_plans (
 id uuid primary key default gen_random_uuid(), name text not null unique,
 min_amount numeric(12,2) not null check(min_amount>0), max_amount numeric(12,2) not null,
 annual_interest_rate numeric(7,2) not null check(annual_interest_rate>=0),
 lock_months integer not null default 3 check(lock_months>0),
 is_active boolean not null default true, created_at timestamptz not null default now(),
 check(max_amount>=min_amount)
);
insert into public.investment_plans(name,min_amount,max_amount,annual_interest_rate)
values ('Starter',20,40,15),('Intermediate',40.01,70,20),('Pro',70.01,100,35),('Executive',100.01,300,50)
on conflict(name) do nothing;

create table if not exists public.investments (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references auth.users(id),
 plan_id uuid references public.investment_plans(id),
 principal numeric(12,2) not null check(principal between 20 and 300),
 annual_rate numeric(7,2) not null check(annual_rate>=0),
 expected_interest numeric(12,2) not null check(expected_interest>=0),
 maturity_amount numeric(12,2) not null,
 investment_date timestamptz, maturity_date timestamptz, duration_months integer not null default 3,
 payment_method text, payment_reference text unique,
 payment_status text not null default 'pending' check(payment_status in ('pending','paid','failed','refunded')),
 status text not null default 'pending_payment' check(status in ('pending_payment','active','matured','withdrawal_pending','withdrawn','cancelled')),
 created_by_admin boolean not null default false, created_by text,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
 check(maturity_amount=principal+expected_interest)
);
create table if not exists public.investment_payments (
 id uuid primary key default gen_random_uuid(), investment_id uuid not null references public.investments(id),
 user_id uuid not null references auth.users(id), gateway text not null, gateway_reference text unique,
 amount numeric(12,2) not null, status text not null default 'pending' check(status in ('pending','successful','failed','refunded')),
 gateway_response jsonb, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table if not exists public.investment_withdrawals (
 id uuid primary key default gen_random_uuid(), investment_id uuid not null unique references public.investments(id),
 user_id uuid not null references auth.users(id), principal numeric(12,2) not null, interest numeric(12,2) not null,
 withdrawal_fee numeric(12,2) not null default 0 check(withdrawal_fee=0), payout_amount numeric(12,2) not null,
 payout_method text, payout_reference text unique,
 status text not null default 'pending' check(status in ('pending','processing','successful','failed','rejected')),
 requested_at timestamptz not null default now(), completed_at timestamptz,
 check(payout_amount=principal+interest)
);
create table if not exists public.investment_audit_logs (
 id uuid primary key default gen_random_uuid(), investment_id uuid references public.investments(id),
 user_id uuid references auth.users(id), action text not null, actor_id text,
 details jsonb not null default '{}'::jsonb, created_at timestamptz not null default now()
);
create index if not exists idx_investments_user on public.investments(user_id);
create index if not exists idx_investments_status on public.investments(status);
create index if not exists idx_investments_maturity on public.investments(maturity_date);
create index if not exists idx_investment_payments_user on public.investment_payments(user_id);
create index if not exists idx_withdrawals_user on public.investment_withdrawals(user_id);
alter table public.investment_plans enable row level security;
alter table public.investments enable row level security;
alter table public.investment_payments enable row level security;
alter table public.investment_withdrawals enable row level security;
alter table public.investment_audit_logs enable row level security;
drop policy if exists "View active investment plans" on public.investment_plans;
create policy "View active investment plans" on public.investment_plans for select to authenticated using(is_active=true);
drop policy if exists "View own investments" on public.investments;
create policy "View own investments" on public.investments for select to authenticated using(auth.uid()=user_id);
drop policy if exists "View own investment payments" on public.investment_payments;
create policy "View own investment payments" on public.investment_payments for select to authenticated using(auth.uid()=user_id);
drop policy if exists "View own investment withdrawals" on public.investment_withdrawals;
create policy "View own investment withdrawals" on public.investment_withdrawals for select to authenticated using(auth.uid()=user_id);
-- No client write policies: all financial mutations run through authenticated server APIs.
