-- Manage creator coupon codes from Supabase Table Editor without editing website code.
create table if not exists public.creator_coupons (
  code text primary key check (code = upper(code) and code ~ '^[A-Z0-9_-]{3,40}$'),
  creator_name text not null check (char_length(trim(creator_name)) between 1 and 100),
  discount_amount integer not null default 100 check (discount_amount between 1 and 378),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.creator_coupons enable row level security;
revoke all on table public.creator_coupons from anon, authenticated;
grant all on table public.creator_coupons to service_role;

insert into public.creator_coupons (code, creator_name, discount_amount)
values ('DAZBERY50', 'DAZBERY', 50)
on conflict (code) do nothing;

alter table public.orders
  add column if not exists coupon_code text;
