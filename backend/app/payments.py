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


def _sign_quote(reference: str, uid: str, plan: str, kes: int) -> str:
    """Proof that WE quoted this amount for this reference. Metadata comes back from Paystack, so it is signed."""
    msg = f"{reference}|{uid}|{plan}|{kes}".encode()
    return hmac.new(settings.paystack_secret.encode(), msg, hashlib.sha256).hexdigest()


async def alert(message: str) -> None:
    """Money needs a human. Always logged; also sent to ALERT_WEBHOOK_URL (Slack/Discord) when it is set."""
    log.critical(message)
    if not settings.alert_webhook_url:
        return
    try:
        await client().post(settings.alert_webhook_url, json={"text": message, "content": message})
    except Exception:  # an alert must never break the webhook
        log.exception("could not send the alert")


async def refund(reference: str, why: str) -> bool:
    """Full refund of one transaction through Paystack. The refund.processed webhook follows by itself."""
    try:
        r = await client().post(f"{PAYSTACK}/refund", json={"transaction": reference, "merchant_note": why},
                                headers=_auth())
        return r.status_code in (200, 201) and bool(r.json().get("status"))
    except Exception:
        log.exception("refund call failed for %s", reference)
        return False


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
        # The price quoted NOW is saved with the payment, so a later price change cannot strand it.
        "metadata": {"user_id": user["id"], "plan": plan_id, "amount_kes": plan["kes"],
                     "quote_sig": _sign_quote(reference, user["id"], plan_id, plan["kes"])},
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
        await alert(f"Payment {reference} has bad metadata. Paid, nothing granted. Check it in Paystack.")
        return "bad_metadata"

    expected = plan["kes"]  # payments started before quotes were saved are checked against today's price
    if meta.get("quote_sig") is not None or meta.get("amount_kes") is not None:
        try:
            quoted = int(meta["amount_kes"])
            genuine = hmac.compare_digest(str(meta.get("quote_sig", "")),
                                          _sign_quote(reference, uid, str(meta.get("plan")), quoted))
        except (KeyError, TypeError, ValueError):
            genuine = False
        if not genuine:
            await alert(f"Payment {reference} has a quote that does not verify. Paid, nothing granted. Check it in Paystack.")
            return "bad_metadata"
        expected = quoted  # what the customer was told at checkout, whatever the price is now

    if d.get("currency") != "KES" or int(d.get("amount", 0)) != expected * 100:
        await alert(f"Payment {reference} for {uid} ({plan_id}): paid {d.get('amount')} {d.get('currency')}, "
                    f"expected {expected * 100} KES. Nothing granted. Refund or fix it in Paystack.")
        return "amount_mismatch"

    action = await process_successful_payment(reference, uid, plan_id, expected)
    if action is None:
        return "duplicate"
    if action == "unapplied":
        # Paid, but the rules refuse it (two checkouts raced). No benefits were given, so give the money back.
        # The payment is now recorded, so a webhook retry says "duplicate": a failed refund must reach a human here.
        if settings.auto_refund_unapplied and await refund(reference, "Duplicate checkout: nothing was granted"):
            await alert(f"Payment {reference} for {uid} ({plan_id}) could not be applied. Refunded automatically.")
            return "unapplied_refunded"
        await alert(f"Payment {reference} for {uid} ({plan_id}) could not be applied and was NOT refunded. "
                    f"Refund it by hand in Paystack.")
        return "unapplied_refund_failed"
    return "applied"
