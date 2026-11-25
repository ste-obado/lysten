"""Profiles (tier + expiry) and payment records. Supabase REST, in-memory fallback for dev."""
import time
from datetime import datetime, timedelta, timezone

from .config import settings
from .http import client
from .limits import LEGACY_TIERS, PLANS, TIERS

_mem_profiles: dict = {}
_mem_payments: set = set()
_mem_payment_rows: list = []
_pcache: dict = {}
PROFILE_TTL = 20  # seconds


##def _supabase() -> bool:
   # return bool(settings.supabase_url and settings.supabase_service_key)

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


def _effective(row: dict) -> dict:
    exp = row.get("tier_expires_at")
    if isinstance(exp, str):
        exp = datetime.fromisoformat(exp.replace("Z", "+00:00"))
    tier = row.get("tier") or "free"
    tier = LEGACY_TIERS.get(tier, tier)  # a row saved before the rename still gets its plan
    if tier not in TIERS:
        tier = "free"
    if tier != "free" and (exp is None or exp <= datetime.now(timezone.utc)):
        tier = "free"
    return {
        "tier": tier,
        "expires_at": exp if tier != "free" else None,
        "display_name": row.get("display_name"),
        "settings": row.get("settings") or {},
    }


async def _load(uid: str) -> dict:
    if not _supabase():
        return _effective(_mem_profiles.get(uid, {}))
    r = await client().get(
        f"{settings.supabase_url}/rest/v1/profiles",
        params={"id": f"eq.{uid}", "select": "tier,tier_expires_at,display_name,settings"},
        headers=_headers(),
    )
    r.raise_for_status()
    rows = r.json()
    return _effective(rows[0] if rows else {})


async def get_profile(uid: str, fresh: bool = False) -> dict:
    hit = _pcache.get(uid)
    if hit and not fresh and hit[0] > time.time():
        return hit[1]
    p = await _load(uid)
    _pcache[uid] = (time.time() + PROFILE_TTL, p)
    return p


async def _save(uid: str, tier: str, expires: datetime) -> None:
    if not _supabase():
        _mem_profiles.setdefault(uid, {}).update({"tier": tier, "tier_expires_at": expires})
    else:
        r = await client().post(
            f"{settings.supabase_url}/rest/v1/profiles",
            headers=_headers({"Prefer": "resolution=merge-duplicates"}),
            json={"id": uid, "tier": tier, "tier_expires_at": expires.isoformat()},
        )
        r.raise_for_status()
    _pcache.pop(uid, None)


async def set_tier(uid: str, tier: str, expires: datetime) -> None:
    """Dev tool only (see dev.py). Real plans are granted through apply_plan after a verified payment."""
    await _save(uid, tier, expires)


def _remember_payment(reference: str, uid: str, plan_id: str, kes: int) -> None:
    _mem_payment_rows.append({"reference": reference, "user_id": uid, "plan": plan_id, "amount_kes": kes,
                              "created_at": datetime.now(timezone.utc).isoformat()})


async def record_payment(reference: str, uid: str, plan_id: str, kes: int) -> bool:
    """True if this reference is new. The unique key makes webhook retries harmless."""
    if not _supabase():
        if reference in _mem_payments:
            return False
        _mem_payments.add(reference)
        _remember_payment(reference, uid, plan_id, kes)
        return True
    r = await client().post(
        f"{settings.supabase_url}/rest/v1/payments",
        headers=_headers(),
        json={"reference": reference, "user_id": uid, "plan": plan_id, "amount_kes": kes},
    )
    if r.status_code == 409:
        return False
    r.raise_for_status()
    return True


async def apply_plan(uid: str, plan_id: str) -> datetime:
    """Extend the same tier from its current expiry; a different tier starts from now."""
    plan = PLANS[plan_id]
    cur = await get_profile(uid, fresh=True)
    now = datetime.now(timezone.utc)
    same = cur["tier"] == plan["tier"] and cur["expires_at"] and cur["expires_at"] > now
    base = cur["expires_at"] if same else now
    expires = base + timedelta(days=plan["days"])
    await _save(uid, plan["tier"], expires)
    return expires


async def process_successful_payment(
    reference: str, uid: str, plan_id: str, kes: int
) -> bool:
    """Record payment and activate plan atomically in Supabase."""

    if not _supabase():
        if reference in _mem_payments:
            return False

        await apply_plan(uid, plan_id)
        _mem_payments.add(reference)
        _remember_payment(reference, uid, plan_id, kes)
        return True

    r = await client().post(
        f"{settings.supabase_url}/rest/v1/rpc/process_successful_payment",
        headers=_headers(),
        json={
            "p_reference": reference,
            "p_user_id": uid,
            "p_plan": plan_id,
            "p_amount_kes": kes,
        },
    )
   
    r.raise_for_status()
    applied = bool(r.json())

    if applied:
       _pcache.pop(uid, None)

    return applied
    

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
        params={"user_id": f"eq.{uid}", "select": "reference,plan,amount_kes,created_at",
                "order": "created_at.desc", "limit": str(limit)},
        headers=_headers(),
    )
    r.raise_for_status()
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
