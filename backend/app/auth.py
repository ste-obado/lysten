import time

import jwt
from fastapi import Header, HTTPException

from .config import settings
from .http import client

_cache: dict = {}


async def current_user(authorization: str | None = Header(default=None)) -> dict:
    if settings.auth_disabled:
        return {"id": "dev-user", "email": "stephenomoto27@gmail.com"}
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
        user = {"id": claims["sub"], "email": claims.get("email", "")}
    else:
        if not settings.supabase_url:
            raise HTTPException(500, "Auth is not configured on the server.")
        r = await client().get(
            f"{settings.supabase_url}/auth/v1/user",
            headers={"apikey": settings.supabase_anon_key, "Authorization": f"Bearer {token}"},
        )
        if r.status_code != 200:
            raise HTTPException(401, "Session expired. Sign in again.")
        j = r.json()
        user = {"id": j["id"], "email": j.get("email", "")}

    if len(_cache) > 2000:
        _cache.clear()
    _cache[token] = (time.time() + 60, user)
    return user
