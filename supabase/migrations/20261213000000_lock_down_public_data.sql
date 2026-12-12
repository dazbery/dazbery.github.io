-- Lock down customer and checkout data while preserving stored review visibility.
-- Existing rows are not deleted. Checkout and review writes must use the Edge Function's service role.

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
alter table public.creator_claims enable row level security;
alter table public."Orders" enable row level security;
alter table public.creator_coupons enable row level security;

revoke all on table public.checkout_sessions from public, anon, authenticated;
revoke all on table public.orders from public, anon, authenticated;
revoke all on table public.reviews from public, anon, authenticated;
revoke all on table public.creator_claims from public, anon, authenticated;
revoke all on table public."Orders" from public, anon, authenticated;
revoke all on table public.creator_coupons from public, anon, authenticated;

grant all on table public.checkout_sessions, public.orders,
  public.reviews, public.creator_coupons to service_role;

-- Let customers see only their own logged-in order records.
grant select on table public.orders to authenticated;

-- Keep reviews readable, but do not expose the private order code.
grant select (customer_name, rating, review_text, is_verified, created_at)
  on table public.reviews to anon, authenticated;

do $$
declare policy_row record;
begin
  for policy_row in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename in ('orders', 'reviews', 'creator_claims')
  loop
    execute format(
      'drop policy %I on %I.%I',
      policy_row.policyname, policy_row.schemaname, policy_row.tablename
    );
  end loop;
end $$;

create policy orders_select_own
  on public.orders for select to authenticated
  using (user_id = (select auth.uid())::text);

-- Preserve existing review rows as readable. New review writes go only through
-- the Edge Function, which checks delivery and customer-name matching.
create policy reviews_read
  on public.reviews for select to anon, authenticated
  using (true);
