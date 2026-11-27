-- 003_stacking_and_bonus.sql: purchases add up (time is banked per tier), purchase bonus quota, refunds.
-- Run ONCE in the Supabase SQL editor, after 002. It is safe to run again.
-- Members who already have a plan keep it: their remaining time becomes their first bank entry on the next purchase
-- (and the app reads them correctly before that).

begin;

alter table public.profiles add column if not exists plan_bank jsonb not null default '{}'::jsonb;
alter table public.profiles add column if not exists plan_bank_at timestamptz;
alter table public.payments add column if not exists refunded_at timestamptz;

-- Purchase bonus: extra text actions / visual analyses that come with a purchase. Separate from the daily quota.
create table if not exists public.quota_bonuses (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  payment_reference text not null references public.payments(reference) on delete cascade,
  kind text not null check (kind in ('text', 'visual')),
  amount integer not null check (amount > 0),
  used integer not null default 0 check (used >= 0 and used <= amount),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists quota_bonuses_user_kind on public.quota_bonuses (user_id, kind, expires_at);
alter table public.quota_bonuses enable row level security;
drop policy if exists "read own bonuses" on public.quota_bonuses;
create policy "read own bonuses" on public.quota_bonuses for select using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------------------------
-- Plan stacking. Every purchase ADDS time, nothing is lost:
--   profiles.plan_bank    = seconds left per tier, e.g. {"pro": 2592000, "max": 2592000}
--   profiles.plan_bank_at = when those seconds were last counted down
-- Only the highest tier with time left runs down; lower tiers wait (their time is kept, not lost).
-- profiles.tier / tier_expires_at stay as a readable summary: the tier running now, and the end of ALL banked time.
-- ---------------------------------------------------------------------------------------------
create or replace function public.plan_tier_days(p_plan text)
returns table (tier text, days integer)
language sql immutable
as $fn$
  select t.tier, t.days
  from (values ('go_daily', 'go', 1), ('lite_weekly', 'lite', 7),
               ('max_monthly', 'max', 30), ('pro_monthly', 'pro', 30)) as t(plan, tier, days)
  where t.plan = case p_plan when 'student_daily' then 'go_daily' when 'student_weekly' then 'lite_weekly'
                             when 'student_monthly' then 'max_monthly' else p_plan end;
$fn$;

-- Count down the bank from p_at to p_now: highest tier first, lower tiers pause.
create or replace function public.burn_plan_bank(p_bank jsonb, p_at timestamptz, p_now timestamptz)
returns jsonb
language plpgsql immutable
as $fn$
declare
  v_left numeric := greatest(0, extract(epoch from (p_now - coalesce(p_at, p_now))));
  v_bank jsonb := coalesce(p_bank, '{}'::jsonb);
  t text; s numeric; v_take numeric;
begin
  foreach t in array array['pro', 'max', 'lite', 'go'] loop
    s := coalesce((v_bank ->> t)::numeric, 0);
    v_take := least(s, v_left);
    v_left := v_left - v_take;
    v_bank := jsonb_set(v_bank, array[t], to_jsonb(s - v_take));
  end loop;
  return v_bank;
end
$fn$;

create or replace function public.plan_bank_total(p_bank jsonb)
returns numeric
language sql immutable
as $fn$
  select coalesce(sum(value::numeric), 0) from jsonb_each_text(coalesce(p_bank, '{}'::jsonb));
$fn$;

create or replace function public.plan_bank_active(p_bank jsonb)
returns text
language plpgsql immutable
as $fn$
declare t text;
begin
  foreach t in array array['pro', 'max', 'lite', 'go'] loop
    if coalesce((p_bank ->> t)::numeric, 0) > 0 then return t; end if;
  end loop;
  return 'free';
end
$fn$;

-- Applies a verified payment: records it once, ADDS its time to the bank, and grants its purchase bonus.
drop function if exists public.process_successful_payment(text, uuid, text, integer);
drop function if exists public.process_successful_payment(text, uuid, text, numeric);
create or replace function public.process_successful_payment(
  p_reference text, p_user_id uuid, p_plan text, p_amount_kes integer,
  p_bonus_text integer default 0, p_bonus_visual integer default 0,
  p_cap_text integer default 0, p_cap_visual integer default 0
) returns boolean
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_plan text; v_tier text; v_days integer; v_rows integer;
  v_now timestamptz := now();
  v_cur_tier text; v_cur_exp timestamptz; v_bank jsonb := '{}'::jsonb; v_at timestamptz;
  v_total numeric; v_ends timestamptz; v_have integer; v_give integer;
begin
  select pt.tier, pt.days into v_tier, v_days from public.plan_tier_days(p_plan) pt;
  if v_tier is null then
    raise exception 'unknown plan %', p_plan;
  end if;
  v_plan := case p_plan when 'student_daily' then 'go_daily' when 'student_weekly' then 'lite_weekly'
                        when 'student_monthly' then 'max_monthly' else p_plan end;

  -- The reference is unique: a retried webhook inserts nothing and grants nothing twice.
  insert into public.payments (reference, user_id, plan, amount_kes)
  values (p_reference, p_user_id, v_plan, p_amount_kes)
  on conflict (reference) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return false;
  end if;

  select tier, tier_expires_at, plan_bank, plan_bank_at into v_cur_tier, v_cur_exp, v_bank, v_at
  from public.profiles where id = p_user_id for update;
  if found and coalesce(v_bank, '{}'::jsonb) = '{}'::jsonb and v_cur_tier <> 'free' and v_cur_exp > v_now then
    -- a member from before stacking existed: start their bank from what they have left
    v_bank := jsonb_build_object(v_cur_tier, floor(extract(epoch from (v_cur_exp - v_now))));
    v_at := v_now;
  end if;

  v_bank := public.burn_plan_bank(v_bank, v_at, v_now);
  v_bank := jsonb_set(v_bank, array[v_tier], to_jsonb(coalesce((v_bank ->> v_tier)::numeric, 0) + v_days * 86400));
  v_total := public.plan_bank_total(v_bank);
  v_ends := v_now + make_interval(secs => v_total::double precision);

  insert into public.profiles (id, tier, tier_expires_at, plan_bank, plan_bank_at)
  values (p_user_id, public.plan_bank_active(v_bank), v_ends, v_bank, v_now)
  on conflict (id) do update set tier = excluded.tier, tier_expires_at = excluded.tier_expires_at,
                                 plan_bank = excluded.plan_bank, plan_bank_at = excluded.plan_bank_at;

  -- Purchase bonus: separate balance, valid while the subscription runs, capped so it cannot pile up forever.
  select coalesce(sum(amount - used), 0) into v_have from public.quota_bonuses
   where user_id = p_user_id and kind = 'text' and expires_at > v_now;
  v_give := least(coalesce(p_bonus_text, 0), greatest(0, coalesce(p_cap_text, 0) - v_have));
  if v_give > 0 then
    insert into public.quota_bonuses (user_id, payment_reference, kind, amount, expires_at)
    values (p_user_id, p_reference, 'text', v_give, v_ends);
  end if;
  select coalesce(sum(amount - used), 0) into v_have from public.quota_bonuses
   where user_id = p_user_id and kind = 'visual' and expires_at > v_now;
  v_give := least(coalesce(p_bonus_visual, 0), greatest(0, coalesce(p_cap_visual, 0) - v_have));
  if v_give > 0 then
    insert into public.quota_bonuses (user_id, payment_reference, kind, amount, expires_at)
    values (p_user_id, p_reference, 'visual', v_give, v_ends);
  end if;
  return true;
end
$fn$;

-- A reversed payment: take its time and its unused bonus back. Returns false if unknown or already reversed.
create or replace function public.revoke_payment(p_reference text)
returns boolean
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_uid uuid; v_plan text; v_done timestamptz; v_tier text; v_days integer;
  v_now timestamptz := now(); v_bank jsonb; v_at timestamptz; v_cur numeric; v_total numeric;
begin
  select user_id, plan, refunded_at into v_uid, v_plan, v_done
  from public.payments where reference = p_reference for update;
  if not found or v_done is not null then
    return false;
  end if;
  update public.payments set refunded_at = v_now where reference = p_reference;
  delete from public.quota_bonuses where payment_reference = p_reference;  -- used units stay used

  select pt.tier, pt.days into v_tier, v_days from public.plan_tier_days(v_plan) pt;
  select plan_bank, plan_bank_at into v_bank, v_at from public.profiles where id = v_uid for update;
  if found and v_tier is not null then
    v_bank := public.burn_plan_bank(v_bank, v_at, v_now);
    v_cur := coalesce((v_bank ->> v_tier)::numeric, 0);
    v_bank := jsonb_set(v_bank, array[v_tier], to_jsonb(greatest(0, v_cur - v_days * 86400)));
    v_total := public.plan_bank_total(v_bank);
    update public.profiles
       set plan_bank = v_bank, plan_bank_at = v_now, tier = public.plan_bank_active(v_bank),
           tier_expires_at = case when v_total > 0 then v_now + make_interval(secs => v_total::double precision) else null end
     where id = v_uid;
  end if;
  return true;
end
$fn$;

-- Use one bonus unit (the one that expires first). Returns its id, or null when there is none.
create or replace function public.take_quota_bonus(p_user_id uuid, p_kind text)
returns bigint
language sql
security definer
set search_path = public
as $fn$
  update public.quota_bonuses b set used = b.used + 1
   where b.id = (select q.id from public.quota_bonuses q
                  where q.user_id = p_user_id and q.kind = p_kind and q.used < q.amount and q.expires_at > now()
                  order by q.expires_at, q.id limit 1 for update skip locked)
  returning b.id;
$fn$;

create or replace function public.return_quota_bonus(p_id bigint)
returns void
language sql
security definer
set search_path = public
as $fn$
  update public.quota_bonuses set used = greatest(0, used - 1) where id = p_id;
$fn$;

revoke all on function public.process_successful_payment(text, uuid, text, integer, integer, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.revoke_payment(text) from public, anon, authenticated;
revoke all on function public.take_quota_bonus(uuid, text) from public, anon, authenticated;
revoke all on function public.return_quota_bonus(bigint) from public, anon, authenticated;
grant execute on function public.process_successful_payment(text, uuid, text, integer, integer, integer, integer, integer) to service_role;
grant execute on function public.revoke_payment(text) to service_role;
grant execute on function public.take_quota_bonus(uuid, text) to service_role;
grant execute on function public.return_quota_bonus(bigint) to service_role;

commit;
