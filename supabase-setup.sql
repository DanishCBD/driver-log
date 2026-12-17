-- ============================================================
--  DRIVER WHEREABOUT — DATABASE SETUP
--  Paste this whole file into Supabase > SQL Editor > New query > Run.
--  Safe to run more than once.
-- ============================================================

-- ---------- 1. User profiles (driver / admin) ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text,
  role text not null default 'driver' check (role in ('driver','admin')),
  created_at timestamptz not null default now()
);

-- Every new login account automatically gets a profile (role = driver)
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', new.email))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users for each row execute function public.handle_new_user();

-- Profiles for accounts that already existed before this script
insert into public.profiles (id, full_name)
select id, email from auth.users on conflict (id) do nothing;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

-- ---------- 2. Settings (one row, edited by management) ----------
create table if not exists public.settings (
  id int primary key default 1 check (id = 1),
  car_model text default '',
  plate_no text default '',
  fuel_l_per_100km numeric,          -- average fuel use, e.g. 7.5
  fuel_price_rm numeric,             -- RM per litre, e.g. 2.05
  tolerance_pct numeric default 15,  -- flag claims this % above expected
  notify_email text default '',
  notify_every_log boolean default true,
  updated_at timestamptz default now()
);
insert into public.settings (id) values (1) on conflict (id) do nothing;

-- ---------- 3. Key locations (edited by management) ----------
create table if not exists public.locations (
  id bigserial primary key,
  name text not null,
  lat double precision not null,
  lng double precision not null,
  radius_m int not null default 300,
  created_at timestamptz not null default now()
);

-- ---------- 4. Driver logs ----------
create table if not exists public.logs (
  id bigserial primary key,
  created_at timestamptz not null default now(),        -- SERVER time (cannot be faked)
  driver_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  log_type text not null check (log_type in ('arrival','refuel')),
  device_time timestamptz,                               -- phone clock, for comparison
  lat double precision,
  lng double precision,
  accuracy_m double precision,
  location_id bigint references public.locations(id) on delete set null,
  location_name text,                                    -- matched key location (or blank)
  odometer_km numeric,
  receipt_amount_rm numeric,
  receipt_litres numeric,
  ocr_text text,
  ocr_value numeric,                                     -- what OCR read, before driver edit
  edited_by_driver boolean default false,
  photo_path text,
  note text
);
create index if not exists logs_created_idx on public.logs (created_at desc);

-- Force server time and real user on every insert (anti-tamper)
create or replace function public.logs_before_insert() returns trigger
language plpgsql as $$
begin
  new.created_at := now();
  new.driver_id := auth.uid();
  return new;
end $$;
drop trigger if exists logs_bi on public.logs;
create trigger logs_bi before insert on public.logs
  for each row execute function public.logs_before_insert();

-- ---------- 5. Security rules (Row Level Security) ----------
alter table public.profiles  enable row level security;
alter table public.settings  enable row level security;
alter table public.locations enable row level security;
alter table public.logs      enable row level security;

drop policy if exists "profiles read"   on public.profiles;
drop policy if exists "profiles admin"  on public.profiles;
create policy "profiles read"  on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());
create policy "profiles admin" on public.profiles for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "settings read"  on public.settings;
drop policy if exists "settings admin" on public.settings;
create policy "settings read"  on public.settings for select to authenticated using (true);
create policy "settings admin" on public.settings for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "locations read"  on public.locations;
drop policy if exists "locations admin" on public.locations;
create policy "locations read"  on public.locations for select to authenticated using (true);
create policy "locations admin" on public.locations for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "logs insert own" on public.logs;
drop policy if exists "logs read"       on public.logs;
drop policy if exists "logs admin edit" on public.logs;
drop policy if exists "logs admin del"  on public.logs;
create policy "logs insert own" on public.logs for insert to authenticated
  with check (driver_id = auth.uid());
create policy "logs read" on public.logs for select to authenticated
  using (driver_id = auth.uid() or public.is_admin());
create policy "logs admin edit" on public.logs for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
create policy "logs admin del" on public.logs for delete to authenticated
  using (public.is_admin());

-- ---------- 6. Photo storage (private bucket) ----------
insert into storage.buckets (id, name, public)
values ('photos', 'photos', false) on conflict (id) do nothing;

drop policy if exists "photos upload own" on storage.objects;
drop policy if exists "photos read"       on storage.objects;
drop policy if exists "photos admin del"  on storage.objects;
create policy "photos upload own" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "photos read" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));
create policy "photos admin del" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and public.is_admin());

-- ---------- 7. Live updates on the management page ----------
do $$ begin
  alter publication supabase_realtime add table public.logs;
exception when duplicate_object then null; end $$;

-- Done. Next: create the two login accounts (README Step 4).
