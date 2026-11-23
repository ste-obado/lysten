"""Abuse and cost guards: request-rate limits, concurrent-stream cap, input checks."""
import base64
import logging
import time

from fastapi import HTTPException, Request

from .config import settings
from .limits import _period
from .store import kv

log = logging.getLogger("lysten.guard")

_MAGIC = {"image/png": b"\x89PNG\r\n\x1a\n", "image/jpeg": b"\xff\xd8\xff"}


def client_ip(request: Request) -> str:
    if settings.trust_proxy:
        fwd = request.headers.get("x-forwarded-for", "")
        if fwd:
            return fwd.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def too_many(code: str, message: str, retry_after: int = 5) -> HTTPException:
    return HTTPException(429, {"code": code, "message": message}, headers={"Retry-After": str(retry_after)})


async def rate_limit(request: Request, uid: str) -> None:
    """Fixed one-minute windows, per user and per IP. Cheap: runs before any AI or DB work."""
    minute = int(time.time() // 60)
    retry = 60 - int(time.time() % 60)
    n = await kv.incr(f"rl:u:{uid}:{minute}", 90)
    if n > settings.rate_user_per_min:
        raise too_many("rate", "Too many requests. Slow down a little.", retry)
    n = await kv.incr(f"rl:ip:{client_ip(request)}:{minute}", 90)
    if n > settings.rate_ip_per_min:
        raise too_many("rate", "Too many requests from this network. Try again shortly.", retry)


async def acquire_stream(uid: str) -> None:
    """At most N answers streaming per user at once. The 120 s expiry is a safety net so a
    crashed worker can never lock a user out for good."""
    n = await kv.incr(f"st:{uid}", 120)
    if n > settings.max_streams_per_user:
        await kv.decr(f"st:{uid}")
        raise too_many("busy", "You already have answers in progress. Wait for one to finish.", 3)


async def release_stream(uid: str) -> None:
    await kv.decr(f"st:{uid}")


def check_image(b64: str, mime: str) -> str:
    """Return clean base64 after checking size and that the bytes really are the claimed image type."""
    if b64.startswith("data:"):
        b64 = b64.split(",", 1)[-1]
    b64 = "".join(b64.split())
    if len(b64) * 3 // 4 > settings.max_image_bytes + 3:
        raise HTTPException(413, "That screenshot is too large. Capture a smaller area.")
    try:
        raw = base64.b64decode(b64, validate=True)
    except Exception:
        raise HTTPException(400, "The screenshot could not be read.")
    if len(raw) > settings.max_image_bytes:
        raise HTTPException(413, "That screenshot is too large. Capture a smaller area.")
    if not raw.startswith(_MAGIC[mime]):
        raise HTTPException(400, "The screenshot is not a valid image.")
    return b64


async def watch_accounts(request: Request, uid: str, tier: str) -> None:
    """Count distinct free accounts seen from one IP per day. Logs a warning past the warn level and,
    only if MAX_ACCOUNTS_PER_IP_DAY is set, refuses further new free accounts from that IP."""
    if tier != "free":
        return
    ip, day = client_ip(request), _period("day")[0]
    seen = f"seen:{uid}:{ip}:{day}"
    if await kv.get(seen):
        return
    await kv.set(seen, "1", 2 * 86400)
    n = await kv.incr(f"ipu:{ip}:{day}", 2 * 86400)
    if n > settings.warn_accounts_per_ip:
        log.warning("many free accounts from one IP: ip=%s accounts_today=%d", ip, n)
    cap = settings.max_accounts_per_ip_day
    if cap and n > cap:
        raise HTTPException(429, {"code": "abuse", "message": "Too many accounts used from this network today."})
