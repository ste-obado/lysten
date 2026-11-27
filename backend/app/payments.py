"""Paystack hosted checkout. A tier is only ever granted from a verified webhook."""
import hashlib
import hmac
import logging
import uuid


from fastapi import HTTPException

from .config import settings
from .db import preview_purchase, process_successful_payment
from .http import client
from .limits import PLANS, resolve_plan
from .subscription import PurchaseBlocked

log = logging.getLogger("lysten.payments")
PAYSTACK = "https://api.paystack.co"


def _auth() -> dict:
    return {"Authorization": f"Bearer {settings.paystack_secret}"}


async def quote(user: dict, plan_id: str) -> dict:
    """What buying this plan would do right now, or a 409 saying why it is refused.

    One active plan per user: the same plan is only offered near its end, a higher plan replaces the current one
    (with credit for what is left), a lower plan is scheduled to start when the current one ends.
    """
    try:
        return await preview_purchase(user["id"], plan_id)
    except PurchaseBlocked as e:
        raise HTTPException(409, {"code": e.code, "message": e.message, **e.extra})


async def init_checkout(user: dict, plan_id: str) -> dict:
    if not settings.paystack_secret:
        raise HTTPException(503, "Payments are not available yet.")
    if not user.get("email"):
        raise HTTPException(400, "Your account needs an email to pay.")
    preview = await quote(user, plan_id)  # refuse duplicate purchases BEFORE any money is taken
    plan = PLANS[plan_id]
    reference = f"lys_{uuid.uuid4().hex}"
    body = {
        "email": user["email"],
        "amount": plan["kes"] * 100,  # Paystack uses the lowest unit (cents)
        "currency": "KES",
        "reference": reference,
        "metadata": {"user_id": user["id"], "plan": plan_id},
    }
    if settings.paystack_callback_url:
        body["callback_url"] = settings.paystack_callback_url
    r = await client().post(f"{PAYSTACK}/transaction/initialize", json=body, headers=_auth())
    j = r.json() if r.status_code == 200 else {}
    if not j.get("status"):
        log.error("paystack init failed: %s %s", r.status_code, r.text[:300])
        raise HTTPException(502, "Could not start the payment. Try again.")
    return {"authorization_url": j["data"]["authorization_url"], "reference": reference, **preview}


def verify_signature(raw_body: bytes, signature: str) -> bool:
    if not settings.paystack_secret or not signature:
        return False
    expected = hmac.new(settings.paystack_secret.encode(), raw_body, hashlib.sha512).hexdigest()
    return hmac.compare_digest(expected, signature)


async def verify_transaction(reference: str) -> dict:
    r = await client().get(f"{PAYSTACK}/transaction/verify/{reference}", headers=_auth())
    r.raise_for_status()
    return r.json()["data"]


async def handle_success(reference: str) -> str:
    """Re-check the payment with Paystack (never trust the webhook body), then grant the plan."""
    d = await verify_transaction(reference)
    if d.get("status") != "success":
        return "not_success"
    meta = d.get("metadata") or {}
    plan_id, uid = resolve_plan(meta.get("plan")), meta.get("user_id")
    plan = PLANS.get(plan_id)
    if not plan or not uid:
        log.error("payment %s has bad metadata", reference)
        return "bad_metadata"
    if d.get("currency") != "KES" or int(d.get("amount", 0)) != plan["kes"] * 100:
        log.error("payment %s amount mismatch: %s %s", reference, d.get("amount"), d.get("currency"))
        return "amount_mismatch"

    action = await process_successful_payment(reference, uid, plan_id, plan["kes"])
    if action is None:
        return "duplicate"
    if action == "unapplied":
        # Paid, but the rules refuse it (two checkouts raced). No benefits were given: refund it in Paystack.
        log.error("payment %s for %s (%s) could not be applied: refund it", reference, uid, plan_id)
        return "unapplied"
    return "applied"
