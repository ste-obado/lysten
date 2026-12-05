"""Runs schema.sql in a throwaway Postgres (pip install pgserver psycopg[binary]) and checks the payment functions.
Skipped automatically when pgserver is not installed."""
import tempfile
import uuid
from pathlib import Path

import pytest

pgserver = pytest.importorskip("pgserver")
psycopg = pytest.importorskip("psycopg")

from app.limits import PLANS, TIER_RANK  # noqa: E402

SCHEMA = Path(__file__).resolve().parent.parent / "schema.sql"
DAY = 86400


@pytest.fixture(scope="module")
def db():
    server = pgserver.get_server(tempfile.mkdtemp(), cleanup_mode="stop")
    with psycopg.connect(server.get_uri(), autocommit=True) as c:
        c.execute("create role anon; create role authenticated; create role service_role;"
                  "create schema auth; create table auth.users(id uuid primary key);"
                  "create function auth.uid() returns uuid language sql as 'select null::uuid';")
        c.execute(SCHEMA.read_text(encoding="utf-8"))
        yield c


def near(a, b, tol=5):
    """Real time passes between two purchases, so seconds are compared with a small tolerance."""
    return abs(float(a) - float(b)) <= tol


def new_user(db):
    uid = str(uuid.uuid4())
    db.execute("insert into auth.users(id) values (%s)", (uid,))
    return uid


def pay(db, uid, plan, ref=None):
    """Returns (what the payment did, its reference)."""
    ref = ref or str(uuid.uuid4())
    return db.execute("select public.process_successful_payment(%s, %s, %s, 1)", (ref, uid, plan)).fetchone()[0], ref


def state(db, uid):
    """(tier, plan_id, seconds left on it, next_plan)"""
    return db.execute(
        "select tier, plan_id, extract(epoch from tier_expires_at - now()), next_plan from public.profiles where id = %s",
        (uid,)).fetchone()


def pass_time(db, uid, days):
    """Move the subscription `days` into the past, as if that much time had gone by."""
    db.execute("update public.profiles set tier_expires_at = tier_expires_at - make_interval(days => %s) where id = %s",
               (days, uid))


def settled(db, uid, days_ahead):
    """(tier, plan, seconds left) as it will be `days_ahead` days from now: an ended plan hands over to the scheduled one."""
    return db.execute(
        "select s.s_tier, s.s_plan, extract(epoch from s.s_exp - now()) from public.profiles p, "
        "public.settle_subscription(p.tier, p.plan_id, p.tier_expires_at, p.plan_ref, p.next_plan, p.next_ref, "
        "now() + make_interval(days => %s)) s where p.id = %s", (days_ahead, uid)).fetchone()


# ---------- the purchase rules ----------

def test_first_purchase_starts_the_plan(db):
    u = new_user(db)
    action, _ = pay(db, u, "pro_monthly")
    tier, plan, secs, nxt = state(db, u)
    assert action == "start" and tier == "pro" and plan == "pro_monthly" and near(secs, 30 * DAY) and nxt is None


def test_same_plan_twice_extends_and_never_stacks(db):
    u = new_user(db)
    pay(db, u, "pro_monthly")
    action, _ = pay(db, u, "pro_monthly")
    tier, plan, secs, nxt = state(db, u)
    # still ONE Pro subscription: the time is longer, there is nothing to multiply the daily allowance with
    assert action == "extend" and tier == "pro" and plan == "pro_monthly" and near(secs, 60 * DAY) and nxt is None


def test_upgrade_replaces_the_plan_and_credits_the_unused_value(db):
    u = new_user(db)
    pay(db, u, "max_monthly")
    action, _ = pay(db, u, "pro_monthly")
    tier, plan, secs, nxt = state(db, u)
    credit = 30 * DAY * (299 / 30) / (799 / 30)                     # 30 days of Max left, valued in Pro days
    assert action == "upgrade" and tier == "pro" and plan == "pro_monthly" and nxt is None
    assert near(secs, 30 * DAY + credit, tol=10)


def test_upgrade_credit_is_proportional_and_capped(db):
    u = new_user(db)
    pay(db, u, "lite_weekly")                                       # 99 KSh of Lite left, worth ~9.9 days of Max
    pay(db, u, "max_monthly")
    assert near(state(db, u)[2], 30 * DAY + 99 / (299 / 30) * DAY, tol=10)
    u2 = new_user(db)
    pay(db, u2, "go_daily")
    pay(db, u2, "pro_monthly")                                       # a day of Go is worth well under a day of Pro
    assert 30 * DAY < state(db, u2)[2] < 31 * DAY


def test_lower_plan_is_scheduled_not_run_now(db):
    u = new_user(db)
    pay(db, u, "pro_monthly")
    action, _ = pay(db, u, "max_monthly")
    tier, plan, secs, nxt = state(db, u)
    assert action == "schedule" and tier == "pro" and plan == "pro_monthly" and nxt == "max_monthly"
    assert near(secs, 30 * DAY)                                      # the running plan's end did not move


def test_scheduled_plan_starts_when_the_running_plan_ends(db):
    u = new_user(db)
    pay(db, u, "pro_monthly"); pay(db, u, "lite_weekly")
    assert settled(db, u, 29)[:2] == ("pro", "pro_monthly")
    tier, plan, secs = settled(db, u, 31)
    assert (tier, plan) == ("lite", "lite_weekly") and near(secs, 37 * DAY, tol=10)  # Lite begins at day 30, ends day 37
    assert settled(db, u, 38)[0] == "free"


def test_only_one_scheduled_slot(db):
    u = new_user(db)
    pay(db, u, "pro_monthly"); pay(db, u, "max_monthly")
    action, ref = pay(db, u, "lite_weekly")
    assert action == "unapplied" and state(db, u)[3] == "max_monthly"  # nothing changed; recorded so it can be refunded
    assert db.execute("select effect, granted_secs from public.payments where reference=%s", (ref,)).fetchone() == ("unapplied", 0)


def test_upgrade_keeps_a_scheduled_downgrade(db):
    u = new_user(db)
    pay(db, u, "lite_weekly"); pay(db, u, "go_daily")                # Lite running, Go waiting
    pay(db, u, "max_monthly")                                        # upgrade
    tier, plan, secs, nxt = state(db, u)
    assert tier == "max" and nxt == "go_daily"


def test_expired_plan_then_new_purchase_starts_fresh(db):
    u = new_user(db)
    pay(db, u, "go_daily")
    pass_time(db, u, 5)
    action, _ = pay(db, u, "max_monthly")
    tier, plan, secs, nxt = state(db, u)
    assert action == "start" and tier == "max" and near(secs, 30 * DAY)


def test_everything_over_then_new_purchase_starts_fresh(db):
    u = new_user(db)
    pay(db, u, "go_daily")
    pay(db, u, "pro_monthly")                                        # upgrade
    pay(db, u, "lite_weekly")                                        # Lite waits behind Pro
    pass_time(db, u, 60)                                             # all of it is long over
    action, _ = pay(db, u, "max_monthly")
    tier, plan, secs, nxt = state(db, u)
    assert action == "start" and tier == "max" and nxt is None


def test_retried_webhook_grants_nothing_twice(db):
    u = new_user(db)
    a1, ref = pay(db, u, "go_daily")
    a2, _ = pay(db, u, "go_daily", ref=ref)
    assert (a1, a2) == ("start", "duplicate") and near(state(db, u)[2], DAY)


def test_old_plan_names_are_still_accepted(db):
    u = new_user(db)
    action, _ = pay(db, u, "student_weekly")
    assert action == "start" and state(db, u)[:2] == ("lite", "lite_weekly")


def test_unknown_plan_is_refused(db):
    u = new_user(db)
    with pytest.raises(Exception):
        pay(db, u, "gold_forever")


# ---------- refunds ----------

def revoke(db, ref):
    return db.execute("select public.revoke_payment(%s)", (ref,)).fetchone()[0]


def test_refunding_the_plan_that_started_ends_it(db):
    u = new_user(db)
    _, ref = pay(db, u, "pro_monthly")
    assert revoke(db, ref) is True
    assert state(db, u)[0] == "free"
    assert revoke(db, ref) is False and revoke(db, "nope") is False  # only once, and unknown references do nothing


def test_refunding_an_extension_takes_back_only_that_time(db):
    u = new_user(db)
    pay(db, u, "pro_monthly")
    _, ref = pay(db, u, "pro_monthly")
    assert revoke(db, ref) is True
    tier, plan, secs, _ = state(db, u)
    assert tier == "pro" and near(secs, 30 * DAY)


def test_refunding_a_scheduled_downgrade_cancels_it(db):
    u = new_user(db)
    pay(db, u, "pro_monthly")
    _, ref = pay(db, u, "max_monthly")
    assert revoke(db, ref) is True
    tier, plan, secs, nxt = state(db, u)
    assert tier == "pro" and nxt is None and near(secs, 30 * DAY)


def test_refunding_an_upgrade_ends_the_upgraded_plan(db):
    u = new_user(db)
    pay(db, u, "max_monthly")
    _, ref = pay(db, u, "pro_monthly")
    assert revoke(db, ref) is True
    assert state(db, u)[0] == "free"


def test_refunding_the_running_plan_hands_over_to_the_scheduled_one(db):
    u = new_user(db)
    _, ref = pay(db, u, "pro_monthly")
    pay(db, u, "lite_weekly")
    assert revoke(db, ref) is True
    tier, plan, secs, nxt = state(db, u)
    assert tier == "lite" and nxt is None and near(secs, 7 * DAY, tol=10)


def test_refund_of_a_finished_plan_changes_nothing(db):
    u = new_user(db)
    _, ref = pay(db, u, "go_daily")
    pass_time(db, u, 3)
    assert revoke(db, ref) is True
    assert state(db, u)[0] == "free"


def test_refund_of_a_payment_that_was_not_applied_changes_nothing(db):
    u = new_user(db)
    pay(db, u, "pro_monthly"); pay(db, u, "max_monthly")
    _, ref = pay(db, u, "lite_weekly")                               # unapplied
    assert revoke(db, ref) is True
    tier, plan, secs, nxt = state(db, u)
    assert tier == "pro" and nxt == "max_monthly" and near(secs, 30 * DAY)


def test_refund_of_a_payment_from_before_this_model_takes_its_days_back(db):
    u = new_user(db)
    db.execute("insert into public.profiles(id, tier, plan_id, tier_expires_at) values (%s, 'pro', 'pro_monthly', now() + interval '60 days')", (u,))
    db.execute("insert into public.payments(reference, user_id, plan, amount_kes) values ('old1', %s, 'pro_monthly', 799)", (u,))
    assert revoke(db, "old1") is True                                # effect is null: it had added its 30 days
    assert near(state(db, u)[2], 30 * DAY)


# ---------- audit ledger and consistency with the app ----------

def test_every_change_is_written_to_the_ledger(db):
    u = new_user(db)
    pay(db, u, "pro_monthly"); pay(db, u, "pro_monthly"); pay(db, u, "max_monthly")
    _, ref = pay(db, u, "pro_monthly")
    revoke(db, ref)
    events = [r[0] for r in db.execute("select event from public.subscription_events where user_id=%s order by id", (u,))]
    assert events == ["start", "extend", "schedule", "extend", "revoke"]
    assert db.execute("select count(*) from public.payments where user_id=%s and effect is not null", (u,)).fetchone()[0] == 4


def test_sql_plan_table_matches_the_app(db):
    for pid, p in PLANS.items():
        row = db.execute("select tier, days, kes, tier_rank from public.plan_info(%s)", (pid,)).fetchone()
        assert row == (p["tier"], p["days"], p["kes"], TIER_RANK[p["tier"]]), pid


def test_the_python_rules_give_the_same_answers_as_the_sql(db):
    """The same purchases, in the same order, through app/subscription.py and through the SQL function."""
    from datetime import datetime, timezone

    from app import subscription as sub

    sequences = [
        ["pro_monthly", "pro_monthly", "max_monthly"],
        ["max_monthly", "pro_monthly", "lite_weekly"],
        ["lite_weekly", "go_daily", "max_monthly", "pro_monthly"],
        ["go_daily", "go_daily", "lite_weekly"],
        ["pro_monthly", "max_monthly", "lite_weekly"],
    ]
    for seq in sequences:
        u = new_user(db)
        now = datetime.now(timezone.utc)
        s = sub.FREE
        for i, plan in enumerate(seq):
            s, action, _ = sub.apply(s, plan, f"r{i}", now)
            assert pay(db, u, plan)[0] == action, seq
        tier, plan_id, secs, nxt = state(db, u)
        assert (tier, plan_id, nxt) == (s.tier, s.plan, s.next_plan), seq
        assert near(secs, (s.expires - now).total_seconds(), tol=30), seq


# ---------- changing a price: the old plan stays next to the new one ----------

@pytest.fixture(scope="module")
def repriced_db():
    """The same schema, but Max has been repriced: max_monthly (299) is still known, max_v2 (399) is the new one."""
    server = pgserver.get_server(tempfile.mkdtemp(), cleanup_mode="stop")
    old = "('max_monthly', 'max', 30, 299, 3)"
    text = SCHEMA.read_text(encoding="utf-8")
    assert old in text
    with psycopg.connect(server.get_uri(), autocommit=True) as c:
        c.execute("create role anon; create role authenticated; create role service_role;"
                  "create schema auth; create table auth.users(id uuid primary key);"
                  "create function auth.uid() returns uuid language sql as 'select null::uuid';")
        c.execute(text.replace(old, old + ", ('max_v2', 'max', 30, 399, 3)"))
        yield c


def test_a_renewal_moves_onto_the_new_plan(repriced_db):
    db = repriced_db
    u = new_user(db)
    pay(db, u, "max_monthly")
    pass_time(db, u, 28)
    action, _ = pay(db, u, "max_v2")
    tier, plan, secs, _ = state(db, u)
    assert action == "extend" and plan == "max_v2" and near(secs, 32 * DAY)


def test_a_refunded_renewal_is_taken_back_even_after_a_repricing(repriced_db):
    db = repriced_db
    u = new_user(db)
    pay(db, u, "max_monthly")
    pass_time(db, u, 28)
    _, ref = pay(db, u, "max_v2")
    revoke(db, ref)
    _, _, secs, _ = state(db, u)
    assert near(secs, 2 * DAY)


def test_upgrade_credit_uses_the_price_of_the_plan_the_person_is_on(repriced_db):
    db = repriced_db
    u = new_user(db)
    pay(db, u, "max_monthly")               # bought at 299
    pass_time(db, u, 15)                    # 15 days left
    action, _ = pay(db, u, "pro_monthly")
    _, _, secs, _ = state(db, u)
    # 15 days x 299/30 = 149.5 KES = 5.6 days of Pro (799/30). At the new Max price (399) it would be 7.5 days.
    assert action == "upgrade" and near(secs, (30 + 15 * 299 / 799) * DAY, tol=60)
