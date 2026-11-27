"""Developer tools for testing. Every route answers 404 unless DEV_MODE=true and ENV is not prod."""
import uuid
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from .auth import current_user
from .config import settings
from .db import get_profile, process_successful_payment, set_tier
from .limits import PLANS, remaining, reset_usage


def dev_enabled() -> bool:
    return settings.dev_mode and settings.env != "prod"


def require_dev():
    if not dev_enabled():
        raise HTTPException(404, "Not found")


router = APIRouter(prefix="/dev", dependencies=[Depends(require_dev)])


async def _state(uid: str) -> dict:
    p = await get_profile(uid, fresh=True)
    return {
        "tier": p["tier"],
        "expires_at": p["expires_at"].isoformat() if p["expires_at"] else None,
        "scheduled": p["scheduled"]["plan"] if p.get("scheduled") else None,
        "remaining": await remaining(uid, p["tier"]),
        "env": settings.env,
        "fake_llm": settings.dev_fake_llm,
        "auth_disabled": settings.auth_disabled,
    }


class TierReq(BaseModel):
    tier: Literal["free", "go", "lite", "max", "pro"]
    days: int = Field(1, ge=1, le=90)


class PayReq(BaseModel):
    plan: str


@router.get("/state")
async def state(user: dict = Depends(current_user)):
    return await _state(user["id"])


@router.post("/tier")
async def tier(req: TierReq, user: dict = Depends(current_user)):
    """Switch yourself to a tier without paying (tests limits and the UI for each tier)."""
    now = datetime.now(timezone.utc)
    await set_tier(user["id"], req.tier, now + timedelta(days=req.days))
    return await _state(user["id"])


@router.post("/reset-usage")
async def reset(user: dict = Depends(current_user)):
    await reset_usage(user["id"])
    return await _state(user["id"])


@router.post("/simulate-payment")
async def simulate_payment(req: PayReq, user: dict = Depends(current_user)):
    """Runs the same grant path as a verified webhook, without Paystack."""
    plan = PLANS.get(req.plan)
    if not plan:
        raise HTTPException(400, "Unknown plan.")
    action = await process_successful_payment(f"dev_{uuid.uuid4().hex}", user["id"], req.plan, plan["kes"])
    return {**await _state(user["id"]), "action": action}
