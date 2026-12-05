"""Profile, settings, payment history and account deletion.

Users never write tier/expiry here: only display_name and settings. Plans change only through
verified payments (see payments.py).
"""
import re
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

from . import auth, guard
from .auth import current_user
from .db import delete_account, get_profile, list_payments, update_profile_fields
from .limits import PLANS, TIER_NAMES, resolve_plan

router = APIRouter()

HOTKEY_RE = re.compile(r"^[A-Za-z0-9+\-_ ,.;/\\`'\[\]=]{0,40}$")  # Electron accelerators such as "Ctrl+Shift+Space"


class SettingsModel(BaseModel):
    theme: Literal["dark", "light", "system"] = "system"
    language: str = Field("English", min_length=1, max_length=30)  # default target for Translate
    text_size: Literal["small", "medium", "large"] = "medium"
    actions_collapsed: bool = False  # chat card: actions open by default after a highlight or screenshot
    hotkey: str = ""

    @field_validator("hotkey")
    @classmethod
    def check_hotkey(cls, v: str) -> str:
        if not HOTKEY_RE.match(v):
            raise ValueError("Invalid hotkey.")
        return v.strip()

    @field_validator("language")
    @classmethod
    def clean_language(cls, v: str) -> str:
        v = " ".join(v.split())
        if not v:
            raise ValueError("Language cannot be empty.")
        return v


class SettingsPatch(BaseModel):
    """Every field optional: send only what changed."""
    theme: Literal["dark", "light", "system"] | None = None
    language: str | None = Field(None, max_length=30)
    text_size: Literal["small", "medium", "large"] | None = None
    actions_collapsed: bool | None = None
    hotkey: str | None = Field(None, max_length=40)


class ProfilePatch(BaseModel):
    display_name: str | None = Field(None, max_length=60)

    @field_validator("display_name")
    @classmethod
    def clean_name(cls, v):
        if v is None:
            return v
        v = " ".join(v.split())
        if any(ord(c) < 32 for c in v):
            raise ValueError("Invalid characters.")
        return v or None  # an empty name clears it


class DeleteReq(BaseModel):
    confirm: str
    keep_going_with_active_plan: bool = False


def _settings_of(profile: dict) -> dict:
    """Stored settings merged over defaults; unknown or invalid stored values fall back to defaults."""
    try:
        return SettingsModel(**(profile.get("settings") or {})).model_dump()
    except Exception:
        return SettingsModel().model_dump()


def _saved_keys(profile: dict) -> list[str]:
    """Which settings the user has really saved. Lets a client keep its own device choices for the rest."""
    stored = profile.get("settings") or {}
    return sorted(k for k in SettingsModel.model_fields if k in stored)


def _profile_view(user: dict, p: dict) -> dict:
    return {
        "id": user["id"],
        "email": user["email"],
        "email_verified": user.get("email_verified"),
        "display_name": p.get("display_name"),
        "tier": p["tier"],
        "tier_name": TIER_NAMES[p["tier"]],
        "plan": p.get("plan"),
        "expires_at": p["expires_at"].isoformat() if p["expires_at"] else None,
        # A paid downgrade waiting for the current plan to end, else null.
        "scheduled": ({**p["scheduled"], "starts_at": p["scheduled"]["starts_at"].isoformat()}
                      if p.get("scheduled") else None),
        "current_ends_at": p["current_ends_at"].isoformat() if p.get("current_ends_at") else None,  # same as expires_at
        "queued": p.get("queued", []),  # deprecated: the scheduled plan as a list of 0 or 1
    }


@router.get("/profile")
async def read_profile(request: Request, user: dict = Depends(current_user)):
    await guard.rate_limit(request, user["id"])
    return _profile_view(user, await get_profile(user["id"]))


@router.patch("/profile")
async def edit_profile(req: ProfilePatch, request: Request, user: dict = Depends(current_user)):
    await guard.rate_limit(request, user["id"])
    if "display_name" in req.model_fields_set:
        await update_profile_fields(user["id"], {"display_name": req.display_name})
    return _profile_view(user, await get_profile(user["id"], fresh=True))


@router.get("/settings")
async def read_settings(request: Request, user: dict = Depends(current_user)):
    await guard.rate_limit(request, user["id"])
    p = await get_profile(user["id"])
    return {**_settings_of(p), "saved": _saved_keys(p)}


@router.patch("/settings")
async def edit_settings(req: SettingsPatch, request: Request, user: dict = Depends(current_user)):
    await guard.rate_limit(request, user["id"])
    current = _settings_of(await get_profile(user["id"], fresh=True))
    current.update(req.model_dump(exclude_none=True))
    try:
        merged = SettingsModel(**current).model_dump()  # validates the combined result
    except Exception as e:
        raise HTTPException(422, f"Invalid settings: {e}")
    stored = {**((await get_profile(user["id"])).get("settings") or {}), **req.model_dump(exclude_none=True)}
    await update_profile_fields(user["id"], {"settings": {k: merged[k] for k in stored if k in merged}})
    return {**merged, "saved": sorted(k for k in stored if k in merged)}


@router.get("/payments/history")
async def payment_history(request: Request, user: dict = Depends(current_user)):
    await guard.rate_limit(request, user["id"])
    rows = await list_payments(user["id"])
    return {"payments": [
        {**r, "label": PLANS.get(resolve_plan(r["plan"]), {}).get("label", r["plan"])} for r in rows
    ]}


@router.post("/account/delete")
async def delete_my_account(req: DeleteReq, request: Request, user: dict = Depends(current_user)):
    """Permanently deletes the login, profile and payment records. Needs the word DELETE."""
    await guard.rate_limit(request, user["id"])
    if req.confirm != "DELETE":
        raise HTTPException(400, {"code": "confirm", "message": 'Type DELETE to confirm.'})
    p = await get_profile(user["id"], fresh=True)
    if p["tier"] != "free" and not req.keep_going_with_active_plan:
        raise HTTPException(409, {"code": "active_plan",
                                  "message": "You have an active plan that will be lost. Confirm to continue."})
    await delete_account(user["id"])
    auth.forget(user["id"])
    return {"deleted": True}
