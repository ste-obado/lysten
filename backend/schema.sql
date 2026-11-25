-- Run in the Supabase SQL editor.
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  tier text not null default 'free' check (tier in ('free','go','lite','max','pro')),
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

-- Applies a verified payment: records it once and activates the plan, in one step.
-- (Drop the old version first if the signature ever changes, so there is only one.)
create or replace function public.process_successful_payment(
  p_reference text, p_user_id uuid, p_plan text, p_amount_kes integer
) returns boolean
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_plan text := case p_plan  -- pre-rename names keep working for payments already in flight
    when 'student_daily' then 'go_daily'
    when 'student_weekly' then 'lite_weekly'
    when 'student_monthly' then 'max_monthly'
    else p_plan end;
  v_tier text;
  v_days integer;
  v_rows integer;
  v_cur_tier text;
  v_cur_exp timestamptz;
  v_base timestamptz;
begin
  select t.tier, t.days into v_tier, v_days
  from (values ('go_daily', 'go', 1), ('lite_weekly', 'lite', 7),
               ('max_monthly', 'max', 30), ('pro_monthly', 'pro', 30)) as t(plan, tier, days)
  where t.plan = v_plan;
  if v_tier is null then
    raise exception 'unknown plan %', p_plan;
  end if;

  -- The reference is unique: a retried webhook inserts nothing and grants nothing twice.
  insert into public.payments (reference, user_id, plan, amount_kes)
  values (p_reference, p_user_id, v_plan, p_amount_kes)
  on conflict (reference) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return false;
  end if;

  -- Same tier and still running: extend from its expiry. Otherwise start from now.
  select tier, tier_expires_at into v_cur_tier, v_cur_exp
  from public.profiles where id = p_user_id for update;
  v_base := case when found and v_cur_tier = v_tier and v_cur_exp > now() then v_cur_exp else now() end;

  insert into public.profiles (id, tier, tier_expires_at)
  values (p_user_id, v_tier, v_base + make_interval(days => v_days))
  on conflict (id) do update set tier = excluded.tier, tier_expires_at = excluded.tier_expires_at;
  return true;
end
$fn$;

revoke all on function public.process_successful_payment(text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.process_successful_payment(text, uuid, text, integer) to service_role;
