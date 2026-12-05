-- 005: a repriced plan can be added next to the old one without disturbing the people on the old one.
--   * a renewal moves the subscriber onto the plan just bought (so they pay, and are credited at, the current price)
--   * a refunded renewal is taken back by tier, so it works even when the plan was repriced in between
-- Nothing changes until a second plan of the same tier exists in plan_info() (see DEPLOY.md, "Changing a price").
begin;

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

commit;
