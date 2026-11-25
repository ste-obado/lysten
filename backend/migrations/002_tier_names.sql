-- 002_tier_names.sql: Student becomes Go / Lite / Max. Run ONCE in the Supabase SQL editor.
--
-- Before running, you can look at the function that is there now:
--   select pg_get_function_arguments(oid) from pg_proc where proname = 'process_successful_payment';
-- Step 3 below replaces it. It removes the two likely older signatures first, so only one version remains.

begin;

-- 1. Old plan names in the payment history.
update public.payments
set plan = case plan
  when 'student_daily' then 'go_daily'
  when 'student_weekly' then 'lite_weekly'
  when 'student_monthly' then 'max_monthly'
  else plan end
where plan like 'student\_%';

-- 2. Allow the new tier names and move current Student members by the plan they last paid for.
alter table public.profiles drop constraint if exists profiles_tier_check;

update public.profiles p
set tier = coalesce((
  select case pay.plan when 'go_daily' then 'go' when 'lite_weekly' then 'lite' else 'max' end
  from public.payments pay
  where pay.user_id = p.id and pay.plan in ('go_daily', 'lite_weekly', 'max_monthly')
  order by pay.created_at desc limit 1), 'lite')
where p.tier = 'student';

alter table public.profiles
  add constraint profiles_tier_check check (tier in ('free', 'go', 'lite', 'max', 'pro'));

-- 3. The function that applies a payment, with the new plan names.
drop function if exists public.process_successful_payment(text, uuid, text, integer);
drop function if exists public.process_successful_payment(text, uuid, text, numeric);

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

commit;
