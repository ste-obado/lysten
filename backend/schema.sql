-- Run in the Supabase SQL editor (fresh database). Existing databases: run the files in migrations/ instead.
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
drop policy if exists "read own profile" on public.profiles;
drop policy if exists "read own payments" on public.payments;
create policy "read own profile" on public.profiles for select using (auth.uid() = id);
create policy "read own payments" on public.payments for select using (auth.uid() = user_id);

-- Subscription state and audit ledger (also in migrations/004_one_subscription.sql).
alter table public.profiles add column if not exists plan_id text;      -- plan running now
alter table public.profiles add column if not exists plan_ref text;     -- payment that started it
alter table public.profiles add column if not exists next_plan text;    -- paid downgrade waiting for the plan to end
alter table public.profiles add column if not exists next_ref text;
alter table public.payments add column if not exists refunded_at timestamptz;
alter table public.payments add column if not exists effect text;       -- start | extend | upgrade | schedule | unapplied
alter table public.payments add column if not exists granted_secs integer;

create table if not exists public.subscription_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  reference text,
  event text not null,                -- start | extend | upgrade | schedule | unapplied | revoke
  plan text,
  expires_at timestamptz,
  detail jsonb,
  created_at timestamptz not null default now()
);
create index if not exists subscription_events_user on public.subscription_events (user_id, created_at desc);
alter table public.subscription_events enable row level security;
drop policy if exists "read own subscription events" on public.subscription_events;
create policy "read own subscription events" on public.subscription_events for select using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------------------------
-- One active subscription per user. Allowances never add up.
--   profiles.tier / tier_expires_at  the plan running now and when it ends
--   profiles.plan_id / plan_ref      which plan it is, and the payment that started it
--   profiles.next_plan / next_ref    a paid DOWNGRADE waiting for the running plan to end (one slot)
--   payments.effect / granted_secs   what each payment did: start | extend | upgrade | schedule | unapplied
--   subscription_events              audit ledger: one row for every start, extend, upgrade, schedule, revoke
-- Daily allowances (text, screenshots, visual) are counted per day in Redis for the ONE running plan and expire
-- with the day. The same rules are in app/subscription.py (tests/test_sql.py checks that the two agree).
-- ---------------------------------------------------------------------------------------------

-- Keep in sync with app/limits.py PLANS (tests/test_sql.py checks it).
create or replace function public.plan_info(p_plan text)
returns table (plan_key text, tier text, days integer, kes integer, tier_rank integer)
language sql immutable
as $fn$
  select t.plan_key, t.tier, t.days, t.kes, t.tier_rank
  from (values ('go_daily', 'go', 1, 20, 1), ('lite_weekly', 'lite', 7, 99, 2),
               ('max_monthly', 'max', 30, 299, 3), ('pro_monthly', 'pro', 30, 799, 4)) as t(plan_key, tier, days, kes, tier_rank)
  where t.plan_key = case p_plan when 'student_daily' then 'go_daily' when 'student_weekly' then 'lite_weekly'
                                 when 'student_monthly' then 'max_monthly' else p_plan end;
$fn$;

create or replace function public.plan_of_tier(p_tier text)
returns text
language sql immutable
as $fn$
  select case p_tier when 'go' then 'go_daily' when 'lite' then 'lite_weekly' when 'max' then 'max_monthly'
                     when 'pro' then 'pro_monthly' end;
$fn$;

-- Bring a stored state up to p_now: a plan that has ended hands over to the scheduled one (starting when the first
-- ended, not when someone looks), or to free.
create or replace function public.settle_subscription(
  p_tier text, p_plan text, p_exp timestamptz, p_ref text, p_next text, p_next_ref text, p_now timestamptz)
returns table (s_tier text, s_plan text, s_exp timestamptz, s_ref text, s_next text, s_next_ref text)
language plpgsql immutable
as $fn$
declare
  v_tier text := coalesce(p_tier, 'free'); v_plan text := p_plan; v_exp timestamptz := p_exp; v_ref text := p_ref;
  v_next text := p_next; v_next_ref text := p_next_ref; v_t text; v_d integer;
begin
  if v_tier <> 'free' and v_plan is null then v_plan := public.plan_of_tier(v_tier); end if;
  loop
    exit when v_tier = 'free' or v_exp is null or v_exp > p_now;
    if v_next is not null then
      select pi.tier, pi.days into v_t, v_d from public.plan_info(v_next) pi;
      v_tier := v_t; v_plan := v_next; v_ref := v_next_ref; v_exp := v_exp + make_interval(days => v_d);
      v_next := null; v_next_ref := null;
    else
      v_tier := 'free'; v_plan := null; v_exp := null; v_ref := null;
    end if;
  end loop;
  if v_tier = 'free' then v_plan := null; v_exp := null; v_ref := null; v_next := null; v_next_ref := null; end if;
  return query select v_tier, v_plan, v_exp, v_ref, v_next, v_next_ref;
end
$fn$;

-- Applies a verified payment: records it once, then applies it under the one-subscription rules.
-- Returns 'duplicate' (same reference again, nothing changes) or what it did:
--   start | extend | upgrade | schedule | unapplied
drop function if exists public.process_successful_payment(text, uuid, text, integer);
drop function if exists public.process_successful_payment(text, uuid, text, numeric);
drop function if exists public.process_successful_payment(text, uuid, text, integer, integer, integer, integer, integer);
create or replace function public.process_successful_payment(
  p_reference text, p_user_id uuid, p_plan text, p_amount_kes integer
) returns text
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_plan text; v_tier text; v_days integer; v_kes integer; v_rank integer;
  v_now timestamptz := now(); v_rows integer; v_action text; v_granted bigint := 0; v_credit bigint := 0;
  c_tier text; c_plan text; c_exp timestamptz; c_ref text; c_next text; c_next_ref text;
  s record; o record; v_cur_rank integer; v_left numeric;
begin
  select pi.plan_key, pi.tier, pi.days, pi.kes, pi.tier_rank into v_plan, v_tier, v_days, v_kes, v_rank
  from public.plan_info(p_plan) pi;
  if v_plan is null then
    raise exception 'unknown plan %', p_plan;
  end if;

  -- The reference is unique: a retried webhook inserts nothing and changes nothing.
  insert into public.payments (reference, user_id, plan, amount_kes)
  values (p_reference, p_user_id, v_plan, p_amount_kes)
  on conflict (reference) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return 'duplicate';
  end if;

  insert into public.profiles (id) values (p_user_id) on conflict (id) do nothing;
  select tier, plan_id, tier_expires_at, plan_ref, next_plan, next_ref
    into c_tier, c_plan, c_exp, c_ref, c_next, c_next_ref
  from public.profiles where id = p_user_id for update;

  select * into s from public.settle_subscription(c_tier, c_plan, c_exp, c_ref, c_next, c_next_ref, v_now);
  c_tier := s.s_tier; c_plan := s.s_plan; c_exp := s.s_exp; c_ref := s.s_ref; c_next := s.s_next; c_next_ref := s.s_next_ref;

  if c_tier = 'free' then
    v_action := 'start';
    v_granted := v_days * 86400;
    c_tier := v_tier; c_plan := v_plan; c_ref := p_reference; c_exp := v_now + make_interval(secs => v_granted);
  else
    select pi.tier_rank into v_cur_rank from public.plan_info(c_plan) pi;
    if v_rank = v_cur_rank then
      -- Same plan again: the same plan runs longer. The daily allowance does not change.
      -- A renewal moves you onto the plan just bought, so a repriced plan takes over from the old one.
      v_action := 'extend';
      v_granted := v_days * 86400;
      c_plan := v_plan;
      c_exp := c_exp + make_interval(secs => v_granted);
    elsif v_rank > v_cur_rank then
      -- Upgrade: the higher plan replaces the current one now; what is left of the old one is credited as extra days.
      v_action := 'upgrade';
      select pi.kes, pi.days into o from public.plan_info(c_plan) pi;
      v_left := greatest(0, extract(epoch from (c_exp - v_now)));
      v_credit := least(v_days * 86400, floor(v_left * (o.kes::numeric / (o.days * 86400)) / (v_kes::numeric / (v_days * 86400))));
      v_granted := v_days * 86400 + v_credit;
      c_tier := v_tier; c_plan := v_plan; c_ref := p_reference; c_exp := v_now + make_interval(secs => v_granted);
      -- a scheduled downgrade is lower than the old plan, so it is still lower than the new one: it stays
    elsif c_next is null then
      -- Downgrade: paid now, starts when the running plan ends.
      v_action := 'schedule';
      v_granted := v_days * 86400;
      c_next := v_plan; c_next_ref := p_reference;
    else
      v_action := 'unapplied';  -- the single scheduled slot is taken: no benefits, to be refunded
    end if;
  end if;

  update public.profiles
     set tier = c_tier, plan_id = c_plan, tier_expires_at = c_exp, plan_ref = c_ref, next_plan = c_next, next_ref = c_next_ref
   where id = p_user_id;
  update public.payments set effect = v_action, granted_secs = v_granted where reference = p_reference;
  insert into public.subscription_events (user_id, reference, event, plan, expires_at, detail)
  values (p_user_id, p_reference, v_action, v_plan, c_exp,
          jsonb_build_object('granted_secs', v_granted, 'credit_secs', v_credit, 'running_plan', c_plan, 'next_plan', c_next));
  return v_action;
end
$fn$;

-- A refunded payment: take back exactly what it gave. Returns false if unknown or already reversed.
create or replace function public.revoke_payment(p_reference text)
returns boolean
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_uid uuid; v_plan text; v_effect text; v_granted integer; v_done timestamptz; v_days integer; v_legacy boolean; v_ptier text; v_ctier text;
  v_now timestamptz := now();
  c_tier text; c_plan text; c_exp timestamptz; c_ref text; c_next text; c_next_ref text; s record;
begin
  select user_id, plan, effect, granted_secs, refunded_at into v_uid, v_plan, v_effect, v_granted, v_done
  from public.payments where reference = p_reference for update;
  if not found or v_done is not null then
    return false;
  end if;
  update public.payments set refunded_at = v_now where reference = p_reference;

  -- Payments from before this model have no effect recorded; they each ADDED their days to the member's time.
  v_legacy := v_effect is null;
  select pi.days, pi.tier into v_days, v_ptier from public.plan_info(v_plan) pi;
  v_effect := coalesce(v_effect, 'extend');
  v_granted := coalesce(v_granted, coalesce(v_days, 0) * 86400);

  select tier, plan_id, tier_expires_at, plan_ref, next_plan, next_ref
    into c_tier, c_plan, c_exp, c_ref, c_next, c_next_ref
  from public.profiles where id = v_uid for update;
  if not found then
    return true;
  end if;
  select * into s from public.settle_subscription(c_tier, c_plan, c_exp, c_ref, c_next, c_next_ref, v_now);
  c_tier := s.s_tier; c_plan := s.s_plan; c_exp := s.s_exp; c_ref := s.s_ref; c_next := s.s_next; c_next_ref := s.s_next_ref;
  select pi.tier into v_ctier from public.plan_info(c_plan) pi;

  if v_effect = 'schedule' and c_next_ref = p_reference then
    c_next := null; c_next_ref := null;                        -- the waiting downgrade is cancelled
  elsif c_tier <> 'free' and v_effect in ('start', 'upgrade', 'schedule') and c_ref = p_reference then
    c_exp := v_now;                                            -- the plan this payment started ends now
  elsif c_tier <> 'free' and v_effect = 'extend' and (c_plan = v_plan or v_legacy or v_ctier = v_ptier) then
    c_exp := c_exp - make_interval(secs => v_granted);         -- the extra time it added is taken back
  end if;
  select * into s from public.settle_subscription(c_tier, c_plan, c_exp, c_ref, c_next, c_next_ref, v_now);

  update public.profiles
     set tier = s.s_tier, plan_id = s.s_plan, tier_expires_at = s.s_exp, plan_ref = s.s_ref,
         next_plan = s.s_next, next_ref = s.s_next_ref
   where id = v_uid;
  insert into public.subscription_events (user_id, reference, event, plan, expires_at, detail)
  values (v_uid, p_reference, 'revoke', v_plan, s.s_exp, jsonb_build_object('was', v_effect, 'running_plan', s.s_plan));
  return true;
end
$fn$;

revoke all on function public.process_successful_payment(text, uuid, text, integer) from public, anon, authenticated;
revoke all on function public.revoke_payment(text) from public, anon, authenticated;
grant execute on function public.process_successful_payment(text, uuid, text, integer) to service_role;
grant execute on function public.revoke_payment(text) to service_role;
