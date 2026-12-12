-- Review the existing database/admin setup before running this migration.
-- The checkout Edge Function uses the service role key for inserts; never expose it in the browser.

create table if not exists public.checkout_sessions (
  razorpay_order_id text primary key,
  order_code text not null unique,
  user_id uuid null references auth.users(id) on delete set null,
  customer_name text not null,
  phone text not null,
  address text not null,
  quantity integer not null check (quantity between 1 and 20),
  coupon text not null default '',
  amount integer not null check (amount > 0),
  status text not null default 'pending',
  payment_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.checkout_sessions enable row level security;
alter table public.orders enable row level security;
alter table public.reviews enable row level security;

do $$
declare policy_row record;
begin
  -- Prevent browser clients from forging orders or bypassing review verification.
  for policy_row in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename in ('orders', 'reviews')
      and cmd in ('INSERT', 'ALL')
  loop
    execute format('drop policy %I on %I.%I', policy_row.policyname, policy_row.schemaname, policy_row.tablename);
  end loop;

  -- Do not expose customer addresses or payment records through broad read policies.
  for policy_row in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename in ('orders', 'reviews')
      and cmd in ('SELECT', 'ALL')
  loop
    execute format('drop policy %I on %I.%I', policy_row.policyname, policy_row.schemaname, policy_row.tablename);
  end loop;
end $$;

drop policy if exists orders_select_own on public.orders;
drop policy if exists reviews_select_approved on public.reviews;

create policy orders_select_own
  on public.orders
  for select
  to authenticated
  using (user_id = (select auth.uid()));

create policy reviews_select_approved
  on public.reviews
  for select
  to anon, authenticated
  using (is_verified = true);

-- Enforce idempotent payment/order writes.
create unique index if not exists orders_payment_id_unique
  on public.orders (payment_id)
  where payment_id is not null;
create unique index if not exists orders_order_code_unique
  on public.orders (order_code)
  where order_code is not null;
