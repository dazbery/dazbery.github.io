-- Review existing policies before running. The checkout Edge Function performs verified writes
-- with the service role key; never expose that key in the browser.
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
      and cmd = 'INSERT'
  loop
    execute format('drop policy %I on %I.%I', policy_row.policyname, policy_row.schemaname, policy_row.tablename);
  end loop;

  -- Do not expose customer addresses or payment records through broad read policies.
  for policy_row in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename = 'orders'
      and cmd = 'SELECT'
  loop
    execute format('drop policy %I on %I.%I', policy_row.policyname, policy_row.schemaname, policy_row.tablename);
  end loop;
end $$;

create policy orders_select_own
  on public.orders
  for select
  to authenticated
  using (user_id = (select auth.uid()));

-- This index makes payment verification idempotent.
create unique index if not exists orders_payment_id_unique
  on public.orders (payment_id)
  where payment_id is not null;
