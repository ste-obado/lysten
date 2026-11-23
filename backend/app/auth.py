import time

import jwt
from fastapi import Depends, Header, HTTPException

from .config import settings
from .http import client

_cache: dict = {}


async def _fetch_user(token: str) -> dict:
    r = await client().get(
        f"{settings.supabase_url}/auth/v1/user",
        headers={"apikey": settings.supabase_anon_key, "Authorization": f"Bearer {token}"},
    )
    if r.status_code != 200:
        raise HTTPException(401, "Session expired. Sign in again.")
    j = r.json()
    return {"id": j["id"], "email": j.get("email", ""), "email_verified": bool(j.get("email_confirmed_at"))}


def forget(uid: str) -> None:
    """Drop cached sessions for a user (used when the account is deleted)."""
    for t in [t for t, (_, u) in _cache.items() if u["id"] == uid]:
        _cache.pop(t, None)


async def current_user(authorization: str | None = Header(default=None)) -> dict:
    if settings.auth_disabled:
        return {"id": "dev-user", "email": "stephenomoto27@gmail.com", "email_verified": True}
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "Sign in to continue.")
    token = authorization[7:].strip()

    hit = _cache.get(token)
    if hit and hit[0] > time.time():
        return hit[1]

    if settings.supabase_jwt_secret:
        try:
            claims = jwt.decode(
                token, settings.supabase_jwt_secret, algorithms=["HS256"], audience="authenticated"
            )
        except jwt.PyJWTError:
            raise HTTPException(401, "Session expired. Sign in again.")
        verified = (claims.get("user_metadata") or {}).get("email_verified")
        user = {"id": claims["sub"], "email": claims.get("email", ""), "email_verified": verified}
        if settings.require_verified_email and verified is None and settings.supabase_url:
            user = await _fetch_user(token)  # the token alone does not say, so ask Supabase
    else:
        if not settings.supabase_url:
            raise HTTPException(500, "Auth is not configured on the server.")
        user = await _fetch_user(token)

    if len(_cache) > 2000:
        _cache.clear()
    _cache[token] = (time.time() + 60, user)
    return user


async def verified_user(user: dict = Depends(current_user)) -> dict:
    """Same as current_user, but refuses an account whose email is not confirmed (when enabled)."""
    if settings.require_verified_email and not user.get("email_verified"):
        raise HTTPException(403, {"code": "verify_email", "message": "Confirm your email to use Lysten."})
    return user
