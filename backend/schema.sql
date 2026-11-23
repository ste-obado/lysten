-- Run in the Supabase SQL editor.
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  tier text not null default 'free' check (tier in ('free','student','pro')),
  tier_expires_at timestamptz
);

create table if not exists public.payments (
  reference text primary key,          -- unique: webhook retries cannot grant a plan twice
  user_id uuid not null references auth.users(id) on delete cascade,
  plan text not null,
  amount_kes integer not null,
  created_at timestamptz not null default now()
);

-- Profile and settings (added with the profile/settings endpoints).
alter table public.profiles add column if not exists display_name text check (char_length(display_name) <= 60);
alter table public.profiles add column if not exists settings jsonb not null default '{}'::jsonb;

alter table public.profiles enable row level security;
alter table public.payments enable row level security;

-- Users may read their own profile. Nobody can write from the app: only the backend
-- (service role key) changes tiers, after a verified payment.
create policy "read own profile" on public.profiles for select using (auth.uid() = id);
create policy "read own payments" on public.payments for select using (auth.uid() = user_id);
