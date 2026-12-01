"""Profiles (the one active subscription) and payment records. Supabase REST, in-memory fallback for dev."""
import logging
import time
from datetime import datetime, timedelta, timezone  # noqa: F401 (timedelta: used by tests through db)

from fastapi import HTTPException

from . import subscription as sub
from .config import settings
from .http import client
from .limits import PLAN_OF_TIER, PLANS, TIER_NAMES, resolve_plan

log = logging.getLogger("lysten")

_mem_profiles: dict = {}
_mem_payments: set = set()
_mem_payment_rows: list = []
_mem_events: list = []
_pcache: dict = {}
PROFILE_TTL = 20  # seconds


def _supabase() -> bool:
    return bool(settings.supabase_url and settings.supabase_service_key) and not settings.auth_disabled


def _headers(extra: dict | None = None) -> dict:
    h = {
        "apikey": settings.supabase_service_key,
        "Authorization": f"Bearer {settings.supabase_service_key}",
        "Content-Type": "application/json",
    }
    if extra:
        h.update(extra)
    return h


def _ts(v) -> datetime | None:
    if isinstance(v, str):
        return datetime.fromisoformat(v.replace("Z", "+00:00"))
    return v


def _effective(row: dict, now: datetime | None = None) -> dict:
    """What the app sees. The plan is settled to `now`: an ended plan hands over to the scheduled one, or to Free."""
    now = now or datetime.now(timezone.utc)
    s = sub.settle(sub.from_row(row), now)
    scheduled = None
    if s.active and s.next_plan:
        scheduled = {"plan": s.next_plan, "tier": PLANS[s.next_plan]["tier"],
                     "tier_name": TIER_NAMES[PLANS[s.next_plan]["tier"]], "days": PLANS[s.next_plan]["days"],
                     "starts_at": s.expires}
    return {
        "tier": s.tier,
        "plan": s.plan,
        "expires_at": s.expires if s.active else None,
        # Kept so older desktop builds keep working: with one active plan this is simply the end date,
        # and `queued` lists the (at most one) scheduled plan.
        "current_ends_at": s.expires if s.active else None,
        "scheduled": scheduled,
        "queued": [{"tier": scheduled["tier"], "days": scheduled["days"]}] if scheduled else [],
        "display_name": row.get("display_name"),
        "settings": row.get("settings") or {},
    }


async def _load_row(uid: str) -> dict:
    """The stored profile row, as is (the plan it shows is worked out by _effective)."""
    if not _supabase():
        return _mem_profiles.get(uid, {})
    r = await client().get(
        f"{settings.supabase_url}/rest/v1/profiles",
        params={"id": f"eq.{uid}",
                "select": "tier,tier_expires_at,plan_id,plan_ref,next_plan,next_ref,display_name,settings"},
        headers=_headers(),
    )
    r.raise_for_status()
    rows = r.json()
    return rows[0] if rows else {}


async def ping() -> bool:
    """One tiny read of the profiles table. A free Supabase project is paused after a week of low database activity;
    a read like this every few minutes counts as activity. Dev (no Supabase) has nothing to wake, so it just says yes."""
    if not _supabase():
        return True
    r = await client().get(f"{settings.supabase_url}/rest/v1/profiles", params={"select": "id", "limit": "1"}, headers=_headers())
    r.raise_for_status()
    return True


async def _load(uid: str) -> dict:
    return _effective(await _load_row(uid))


async def get_profile(uid: str, fresh: bool = False) -> dict:
    hit = _pcache.get(uid)
    if hit and not fresh and hit[0] > time.time():
        return hit[1]
    p = await _load(uid)
    _pcache[uid] = (time.time() + PROFILE_TTL, p)
    return p


async def _save(uid: str, s: sub.Sub) -> None:
    """Write the subscription state (dev tool and in-memory path; Supabase does this inside its SQL functions)."""
    fields = sub.to_row(s)
    if not _supabase():
        _mem_profiles.setdefault(uid, {}).update(fields)
    else:
        r = await client().post(
            f"{settings.supabase_url}/rest/v1/profiles",
            headers=_headers({"Prefer": "resolution=merge-duplicates"}),
            json={"id": uid, **{k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in fields.items()}},
        )
        r.raise_for_status()
    _pcache.pop(uid, None)


async def set_tier(uid: str, tier: str, expires: datetime) -> None:
    """Dev tool only (see dev.py). Real plans are granted through process_successful_payment after a verified payment."""
    await _save(uid, sub.Sub(tier=tier, plan=PLAN_OF_TIER.get(tier), expires=expires) if tier != "free" else sub.FREE)


def _log_event(uid: str, reference: str, event: str, plan: str | None, expires: datetime | None) -> None:
    """In-memory copy of the audit ledger (Supabase writes public.subscription_events inside its SQL functions)."""
    _mem_events.append({"user_id": uid, "reference": reference, "event": event, "plan": plan,
                        "expires_at": expires, "created_at": datetime.now(timezone.utc)})


def _remember_payment(reference: str, uid: str, plan_id: str, kes: int, effect: str, granted: int) -> None:
    _mem_payment_rows.append({"reference": reference, "user_id": uid, "plan": plan_id, "amount_kes": kes,
                              "created_at": datetime.now(timezone.utc).isoformat(), "refunded_at": None,
                              "effect": effect, "granted_secs": granted})


async def preview_purchase(uid: str, plan_id: str) -> dict:
    """What buying this plan would do now (start / extend / upgrade / schedule). Raises subscription.PurchaseBlocked
    when checkout must be refused (duplicate plan, or a downgrade is already waiting)."""
    return sub.check_purchase(sub.from_row(await _load_row(uid)), plan_id, datetime.now(timezone.utc))


async def process_successful_payment(reference: str, uid: str, plan_id: str, kes: int) -> str | None:
    """Record a verified payment once and apply it under the one-subscription rules, atomically in Supabase.

    Returns what it did ("start", "extend", "upgrade", "schedule", "unapplied") or None for a repeat of the same
    reference (webhook retries are harmless).
    """
    plan_id = resolve_plan(plan_id) or plan_id
    if plan_id not in PLANS:
        raise ValueError(f"unknown plan {plan_id}")

    if not _supabase():
        if reference in _mem_payments:
            return None
        now = datetime.now(timezone.utc)
        new, action, granted = sub.apply(sub.from_row(await _load_row(uid)), plan_id, reference, now)
        _mem_payments.add(reference)
        _remember_payment(reference, uid, plan_id, kes, action, granted)
        await _save(uid, new)
        _log_event(uid, reference, action, plan_id, new.expires)
        return action

    r = await client().post(
        f"{settings.supabase_url}/rest/v1/rpc/process_successful_payment",
        headers=_headers(),
        json={"p_reference": reference, "p_user_id": uid, "p_plan": plan_id, "p_amount_kes": kes},
    )
    r.raise_for_status()
    action = r.json()
    _pcache.pop(uid, None)
    return None if action in (None, "duplicate") else action


async def revoke_payment(reference: str) -> bool:
    """A refunded payment: take back what it gave (see subscription.revoke). False if unknown or already reversed."""
    if not _supabase():
        row = next((p for p in _mem_payment_rows if p["reference"] == reference), None)
        if not row or row["refunded_at"]:
            return False
        now = datetime.now(timezone.utc)
        row["refunded_at"] = now.isoformat()
        uid = row["user_id"]
        new = sub.revoke(sub.from_row(await _load_row(uid)), row["effect"], resolve_plan(row["plan"]), reference,
                         row["granted_secs"], now)
        await _save(uid, new)
        _log_event(uid, reference, "revoke", row["plan"], new.expires)
        return True
    r = await client().post(f"{settings.supabase_url}/rest/v1/rpc/revoke_payment", headers=_headers(),
                            json={"p_reference": reference})
    r.raise_for_status()
    _pcache.clear()
    return bool(r.json())


# ---- profile, settings, payment history, account deletion ----

async def update_profile_fields(uid: str, fields: dict) -> None:
    """Change display_name / settings only. Never touches tier or expiry (those are backend-only)."""
    if not _supabase():
        _mem_profiles.setdefault(uid, {}).update(fields)
    else:
        r = await client().post(
            f"{settings.supabase_url}/rest/v1/profiles",
            headers=_headers({"Prefer": "resolution=merge-duplicates"}),
            json={"id": uid, **fields},
        )
        r.raise_for_status()
    _pcache.pop(uid, None)


async def list_payments(uid: str, limit: int = 50) -> list[dict]:
    if not _supabase():
        rows = [p for p in _mem_payment_rows if p["user_id"] == uid]
        return sorted(rows, key=lambda p: p["created_at"], reverse=True)[:limit]
    r = await client().get(
        f"{settings.supabase_url}/rest/v1/payments",
        params={"user_id": f"eq.{uid}", "select": "reference,plan,amount_kes,created_at,refunded_at,effect",
                "order": "created_at.desc", "limit": str(limit)},
        headers=_headers(),
    )
    if r.status_code >= 400:
        # Log Supabase's real reason (missing table or column, bad key...) instead of a bare 500.
        log.error("payment history failed: %s %s", r.status_code, r.text[:300])
        raise HTTPException(502, "Payment history is unavailable right now. Please try again later.")
    return r.json()


async def delete_account(uid: str) -> None:
    """Remove the login. In Supabase the profile and payment rows go with it (on delete cascade)."""
    if not _supabase():
        _mem_profiles.pop(uid, None)
        _mem_payment_rows[:] = [p for p in _mem_payment_rows if p["user_id"] != uid]
    else:
        r = await client().delete(f"{settings.supabase_url}/auth/v1/admin/users/{uid}", headers=_headers())
        if r.status_code not in (200, 204, 404):
            r.raise_for_status()
    _pcache.pop(uid, None)
