import hashlib
import json
import logging
import time
from contextlib import asynccontextmanager
from typing import Literal

import anyio
import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator, model_validator

from . import account, cache, db, guard, http, payments
from .screenblock import ScreenFilter, clean_transcript
from .dev import dev_enabled, router as dev_router
from .actions import ACTIONS, NEED_IMAGE, build_messages, max_tokens_for, solve_messages, transcribe_messages, wants_two_stage
from .auth import current_user, verified_user
from .config import settings
from .db import get_profile, revoke_payment
from .limits import (OFFERED, PLANS, TIER_NAMES, TIERS, CapacityError, LimitError, consume, refund, remaining,
                     reserve_tokens, settle_tokens, tokens_left)
from .llm import LLMError, reasoning_override, vision_reasoning_override, complete, estimate_tokens, stream_chat
from .store import kv

# Without this, INFO lines (the per-request usage log) are silently dropped.
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("lysten")
APP_VERSION = "v19"  # shown by /health, so you can tell which build is actually running
SSE = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}


@asynccontextmanager
async def lifespan(_: FastAPI):
    if settings.env == "prod" and settings.auth_disabled:
        raise RuntimeError("AUTH_DISABLED=true is not allowed when ENV=prod")
    if settings.env == "prod" and (settings.dev_mode or settings.dev_fake_llm):
        raise RuntimeError("DEV_MODE and DEV_FAKE_LLM are not allowed when ENV=prod")
    if settings.env == "prod" and not settings.redis_url:
        raise RuntimeError("REDIS_URL is required in production (usage limits must persist)")
    if settings.env == "prod":
        missing = [n for n, v in {
            "GROQ_API_KEY": settings.groq_api_key,
            "VISION_API_KEY (or OPENROUTER_API_KEY)": settings.vision_key,
            "SUPABASE_URL": settings.supabase_url,
            "SUPABASE_SERVICE_KEY": settings.supabase_service_key,
            "SUPABASE_ANON_KEY or SUPABASE_JWT_SECRET": settings.supabase_anon_key or settings.supabase_jwt_secret,
            "PAYSTACK_SECRET_KEY": settings.paystack_secret,
            "PAYSTACK_CALLBACK_URL (https)": settings.paystack_callback_url.startswith("https://"),
        }.items() if not v]
        if missing:
            raise RuntimeError("Missing or invalid production settings: " + ", ".join(missing))
    yield
    await http.close()


# No public API docs in production.
_docs = {} if settings.env != "prod" else {"docs_url": None, "redoc_url": None, "openapi_url": None}
app = FastAPI(title="Lysten API", lifespan=lifespan, **_docs)
app.include_router(dev_router)
app.include_router(account.router)


@app.middleware("http")
async def limit_body_size(request: Request, call_next):
    """Refuse oversized requests early. Also set client_max_body_size (or similar) on your proxy."""
    cl = request.headers.get("content-length", "")
    if cl.isdigit() and int(cl) > settings.max_body_bytes:
        return JSONResponse(status_code=413, content={"detail": "Request too large."})
    return await call_next(request)


def sse(obj: dict) -> str:
    return f"data: {json.dumps(obj)}\n\n"


MAX_HISTORY = 6
MAX_MSG_CHARS = 2000


class Msg(BaseModel):
    role: Literal["user", "assistant"]
    content: str

    @field_validator("content")
    @classmethod
    def clip(cls, v: str) -> str:
        return v[:MAX_MSG_CHARS]  # the server decides the cap, not the app


class ActReq(BaseModel):
    action: str
    source: Literal["typed", "selection", "screen_ocr", "screen_visual"] = "selection"
    text: str = Field("", max_length=12000)
    instruction: str = Field("", max_length=500)
    language: str = Field("English", max_length=30)
    image_b64: str | None = Field(None, max_length=6_000_000)
    mime: Literal["image/png", "image/jpeg"] = "image/jpeg"
    history: list[Msg] = Field(default_factory=list, max_length=40)
    doc: bool = False  # the user asked for a Word/PDF document: write it in full

    @model_validator(mode="after")
    def keep_recent_history(self):
        self.history = self.history[-MAX_HISTORY:]  # only the last few messages ever reach the model
        return self


def validate(req: ActReq) -> dict:
    spec = ACTIONS.get(req.action)
    if not spec:
        raise HTTPException(400, "Unknown action.")
    kind = spec["kind"]
    # Total text the model will see. Drop the oldest history first; refuse if the new input alone is too big.
    while req.history and len(req.text) + len(req.instruction) + sum(len(m.content) for m in req.history) > settings.max_input_chars:
        req.history.pop(0)
    if len(req.text) + len(req.instruction) > settings.max_input_chars:
        raise HTTPException(413, "That is too much text at once. Select a shorter part.")
    if kind == "image" or (kind == "chat" and req.image_b64):
        if not req.image_b64:
            raise HTTPException(400, "This action needs a screenshot.")
        req.image_b64 = guard.check_image(req.image_b64, req.mime)
        req.source = "screen_visual"
        if kind == "chat" and not req.instruction.strip():
            req.instruction = "Explain this."
    else:
        if req.image_b64 or req.source == "screen_visual":
            raise HTTPException(400, "This action works on text.")
        if kind == "chat" and not (req.instruction or req.text):
            raise HTTPException(400, "Type a question.")
        if kind == "chat" and not req.instruction:
            req.instruction = "Explain this."
        if kind == "text" and not req.text.strip():
            raise HTTPException(400, "Select some text first.")
        if req.action == "custom" and not req.instruction.strip():
            raise HTTPException(400, "This custom action has no prompt.")
    return spec


@app.get("/health")
async def health():
    # Which provider reads screenshots, so a wrong .env is visible at a glance. No keys, only host and model names.
    vision = {"model": settings.vision_model, "host": settings.vision_base.split("//")[-1].split("/")[0],
              "fallback": settings.vision_fallback_model or None}
    return {"ok": True, "version": APP_VERSION, "screen_solver": settings.screen_solver, "vision": vision}


@app.get("/ready")
async def ready():
    """Health check that also proves Redis is reachable. Point your uptime monitor here."""
    try:
        await kv.ping()
    except Exception:
        log.exception("redis not reachable")
        return JSONResponse(status_code=503, content={"ok": False})
    return {"ok": True}


@app.get("/keepalive")
async def keepalive():
    """Point a free uptime monitor here every 5 to 10 minutes. It keeps this API awake and gives a free Supabase project
    a real database read, so the project is not paused for inactivity. /ready stays Redis-only."""
    try:
        await db.ping()
    except Exception:
        log.exception("supabase not reachable")
        return JSONResponse(status_code=503, content={"ok": False})
    return {"ok": True}


@app.get("/plans")
async def plans():
    return {"plans": [{"id": k, **v, "name": TIER_NAMES[v["tier"]]} for k, v in OFFERED.items()], "tiers": TIERS, "tier_names": TIER_NAMES}


def _scheduled_view(p: dict) -> dict | None:
    sc = p.get("scheduled")
    return {**sc, "starts_at": sc["starts_at"].isoformat()} if sc else None


@app.get("/me")
async def me(user: dict = Depends(current_user)):
    p = await get_profile(user["id"])
    return {
        "id": user["id"],
        "email": user["email"],
        "display_name": p.get("display_name"),
        "tier": p["tier"],
        "tier_name": TIER_NAMES[p["tier"]],
        "dev": dev_enabled(),
        "expires_at": p["expires_at"].isoformat() if p["expires_at"] else None,
        "plan": p["plan"],
        "scheduled": _scheduled_view(p),
        "current_ends_at": p["current_ends_at"].isoformat() if p.get("current_ends_at") else None,  # same as expires_at
        "queued": p.get("queued", []),  # deprecated: the scheduled plan as a list of 0 or 1
        "limits": TIERS[p["tier"]],
        "remaining": await remaining(user["id"], p["tier"]),
        "tokens": await tokens_left(user["id"], p["tier"]),
    }


def ai_error_message(e: Exception) -> str:
    """Say the real reason. 'The AI is busy' for every failure hides bugs, and hides a rate limit you can fix."""
    kind = getattr(e, "kind", "other") if isinstance(e, LLMError) else ("network" if isinstance(e, httpx.TransportError) else "other")
    return {
        "rate": "Lysten is handling a lot of requests right now. Try again in a few seconds.",
        "too_large": "That was too much for the AI at once. Select less text or capture a smaller area.",
        "network": "Lysten could not reach the AI. Try again in a moment.",
        "auth": "The AI service is not available right now. We have been told. Try again later.",
    }.get(kind, "Something went wrong on our side. Try again.")


def limit_response(e: LimitError, tier: str) -> JSONResponse:
    return JSONResponse(
        status_code=429,
        content={"detail": {"code": "limit", "counter": e.counter, "limit": e.limit,
                            "period": e.period, "tier": tier}},
    )


def capacity_response() -> JSONResponse:
    return JSONResponse(
        status_code=503, headers={"Retry-After": "600"},
        content={"detail": {"code": "capacity", "message": "Lysten is very busy today. Try again later."}},
    )


def log_usage(uid: str, tier: str, req: ActReq, model: str, status: str, tin: int, tout: int,
              ms: int, finish: str | None) -> None:
    """One line per request: who (hashed), what, how many tokens, how it ended. Feeds cost review."""
    log.info("usage %s", json.dumps({
        "u": hashlib.sha256(uid.encode()).hexdigest()[:8], "tier": tier, "action": req.action,
        "src": req.source, "model": model, "status": status, "in": tin, "out": tout, "ms": ms,
        "finish": finish}))
    if finish == "length":
        log.warning("answer cut off at the output cap: action=%s (raise MAX_OUT for it)", req.action)


@app.post("/v1/act")
async def act(req: ActReq, request: Request, user: dict = Depends(verified_user)):
    validate(req)
    uid = user["id"]
    await guard.rate_limit(request, uid)
    tier = (await get_profile(uid))["tier"]
    await guard.watch_accounts(request, uid, tier)

    model, messages = build_messages(req, tier)

    # Cached answers are free and instant.
    ckey = cache.cache_key(req, model)
    if ckey:
        hit = await cache.get(ckey)
        if hit:
            async def cached():
                yield sse({"type": "delta", "t": hit})
                done = {"type": "done", "cached": True, "tier": tier, "remaining": await remaining(uid, tier)}
                if dev_enabled():
                    done["debug"] = {"cached": True}
                yield sse(done)
            return StreamingResponse(cached(), media_type="text/event-stream", headers=SSE)

    max_out = max_tokens_for(req)
    tin = estimate_tokens(messages)

    # Take everything this request needs. On any refusal, hand back what was already taken.
    await guard.acquire_stream(uid)
    taken: list[str] = []
    res = None
    try:
        taken = await consume(uid, tier, req.source)
        res = await reserve_tokens(uid, tier, tin + max_out)
    except (LimitError, CapacityError) as e:
        await refund(taken)
        await guard.release_stream(uid)
        return limit_response(e, tier) if isinstance(e, LimitError) else capacity_response()
    except BaseException:
        await refund(taken)
        await guard.release_stream(uid)
        raise

    async def gen():
        parts: list[str] = []
        usage: dict = {}
        t0, first = time.perf_counter(), None
        status = "cancelled"  # stays this if the app pressed Stop or went away mid-answer
        # A typed request about a screenshot begins with a hidden transcript of what the model saw (see screenblock.py).
        sf = ScreenFilter() if (req.action == "chat" and req.image_b64) else None
        use_model, use_messages, extra_tok = model, messages, 0
        try:
            if wants_two_stage(req):
                # Stage 1: the vision model only READS the screenshot. Stage 2: the reasoning text model answers from that text,
                # the same way it answers a highlighted question. A vision model asked for 'just the answer' tends to guess.
                try:
                    yield sse({"type": "phase", "phase": "reading"})
                    tmodel, tmsgs = transcribe_messages(req)
                    tusage: dict = {}
                    raw: list[str] = []
                    vision_reasoning_override.set(settings.vision_read_reasoning)  # copying text needs no thinking: saves the hidden tokens
                    try:
                        async for chunk in stream_chat(tmodel, tmsgs, settings.max_transcript_tokens, tusage):
                            raw.append(chunk)
                    finally:
                        vision_reasoning_override.set(None)  # a later direct answer by the vision model uses the normal setting
                    transcript = clean_transcript("".join(raw))
                    tp, tc = tusage.get("prompt_tokens") or 0, tusage.get("completion_tokens") or 0
                    extra_tok = tp + tc
                    log_usage(uid, tier, req, tmodel, "read", tp, tc, round((time.perf_counter() - t0) * 1000), tusage.get("finish_reason"))
                    if len(transcript) >= 8:
                        use_model, use_messages = solve_messages(req, tier, transcript)
                        sf = None
                        reasoning_override.set(settings.solve_reasoning_effort)  # a calculation deserves more thinking than a quick explanation
                        yield sse({"type": "screen_text", "text": transcript})
                        yield sse({"type": "phase", "phase": "solving"})
                except Exception:
                    log.exception("reading the screenshot failed; the vision model will answer directly")
            if req.source == "screen_ocr" and dev_enabled():
                logging.getLogger("lysten").info("DEBUG_OCR %r", req.text)  # dev only: it is the user's screen content
            for attempt in (1, 2):  # the provider sometimes returns nothing: one quiet retry before the user sees an error
                held, hold = "", req.source == "screen_ocr"  # an OCR answer may be just NEED_IMAGE: hold the first few characters back
                if attempt == 2:
                    reasoning_override.set("low")  # an empty answer is often reasoning that used up the output cap: think less this time
                    if sf is not None:
                        sf = ScreenFilter()
                async for chunk in stream_chat(use_model, use_messages, max_out, usage):
                    if first is None:
                        first = time.perf_counter() - t0
                    out = sf.feed(chunk) if sf else chunk
                    if not out:
                        continue
                    if hold:
                        held += out
                        probe = held.lstrip()
                        if len(probe) < len(NEED_IMAGE) and NEED_IMAGE.startswith(probe):
                            continue  # could still turn into the marker
                        hold = False
                        if probe.startswith(NEED_IMAGE):
                            status = "need_image"  # the text was not good enough: the app resends with the screenshot. Nothing is counted.
                            yield sse({"type": "need_image"})
                            return
                        out = held
                    parts.append(out)
                    yield sse({"type": "delta", "t": out})
                if hold and held.strip():  # the answer ended while still short
                    parts.append(held)
                    yield sse({"type": "delta", "t": held})
                if "".join(parts).strip():
                    break
            if sf:
                tail = sf.finish()
                if tail:
                    parts.append(tail)
                    yield sse({"type": "delta", "t": tail})
                if sf.text and "".join(parts).strip():
                    yield sse({"type": "screen_text", "text": sf.text[:12000]})
            answer = "".join(parts)
            if not answer.strip():
                status = "empty"
                yield sse({"type": "error", "message": "No answer came back. Try again."})
                return
            status = "ok"
            if ckey:
                await cache.put(ckey, answer)
            done = {"type": "done", "cached": False, "tier": tier, "remaining": await remaining(uid, tier)}
            if dev_enabled():
                done["debug"] = {"model": use_model, "source": req.source, "first_token_ms": round((first or 0) * 1000),
                                 "total_ms": round((time.perf_counter() - t0) * 1000), "chars": len(answer)}
            if usage.get("finish_reason") == "length":
                done["truncated"] = True  # the app tells the user the answer was cut off
            yield sse(done)
        except Exception as e:
            log.exception("llm failure")
            status = "error"
            yield sse({"type": "error", "message": ai_error_message(e)})
        finally:
            # Runs on success, failure and Stop. Shielded so a cancelled request still settles its books.
            with anyio.CancelScope(shield=True):
                answer = "".join(parts)
                delivered = bool(answer.strip())
                if status in ("error", "empty") or not delivered:
                    await refund(taken)  # nothing useful reached the user: do not count it
                if delivered:
                    ptok = usage.get("prompt_tokens") or tin
                    ctok = usage.get("completion_tokens") or int(len(answer) / 3 * 1.5)  # allow for hidden reasoning
                else:
                    ptok, ctok = (usage.get("prompt_tokens") or 0), 0
                await settle_tokens(res, ptok + ctok + extra_tok if (delivered or usage or extra_tok) else 0)
                await guard.release_stream(uid)
                log_usage(uid, tier, req, use_model, status, ptok, ctok,
                          round((time.perf_counter() - t0) * 1000), usage.get("finish_reason"))

    return StreamingResponse(gen(), media_type="text/event-stream", headers=SSE)


class Item(BaseModel):
    text: str = Field(max_length=1500)
    answer: str = Field(max_length=1500)


class RevisionReq(BaseModel):
    kind: Literal["flashcards", "quiz"] = "flashcards"
    items: list[Item] = Field(min_length=1, max_length=10)


REVISION_PROMPTS = {
    "flashcards": 'Return ONLY a JSON array of 5 to 8 flashcards: [{"q": "...", "a": "..."}].',
    "quiz": ('Return ONLY a JSON array of 5 multiple-choice questions: '
             '[{"q": "...", "options": ["...","...","...","..."], "answer_index": 0}].'),
}
REVISION_MAX_OUT = 900
REVISION_MAX_CHARS = 8000


@app.post("/v1/revision-pack")
async def revision_pack(req: RevisionReq, request: Request, user: dict = Depends(verified_user)):
    uid = user["id"]
    if sum(len(i.text) + len(i.answer) for i in req.items) > REVISION_MAX_CHARS:
        raise HTTPException(413, "Too much material for one revision pack. Pick fewer items.")
    await guard.rate_limit(request, uid)
    tier = (await get_profile(uid))["tier"]
    material = "\n\n".join(f"Text: {i.text}\nAnswer given: {i.answer}" for i in req.items)
    messages = [
        {"role": "system", "content": "You make revision material from a student's study notes. Output valid JSON only."},
        {"role": "user", "content": f"{REVISION_PROMPTS[req.kind]}\nBase it on these notes:\n---\n{material}\n---"},
    ]
    taken: list[str] = []
    res = None
    try:
        taken = await consume(uid, tier, "selection")
        res = await reserve_tokens(uid, tier, estimate_tokens(messages) + REVISION_MAX_OUT)
    except (LimitError, CapacityError) as e:
        await refund(taken)
        return limit_response(e, tier) if isinstance(e, LimitError) else capacity_response()
    usage: dict = {}
    try:
        raw = await complete(settings.text_model_for(tier), messages, REVISION_MAX_OUT, usage)
        start, end = raw.find("["), raw.rfind("]")
        cards = json.loads(raw[start:end + 1])
        if not isinstance(cards, list) or not cards:
            raise ValueError("empty")
    except Exception:
        log.exception("revision pack failed")
        await refund(taken)
        await settle_tokens(res, usage.get("prompt_tokens", 0) + usage.get("completion_tokens", 0))
        raise HTTPException(502, "Could not build the revision pack. Try again.")
    used = (usage.get("prompt_tokens", 0) + usage.get("completion_tokens", 0)) or (
        estimate_tokens(messages) + int(len(raw) / 3 * 1.5))
    await settle_tokens(res, used)
    return {"kind": req.kind, "cards": cards[:8], "remaining": await remaining(uid, tier)}


class CheckoutReq(BaseModel):
    plan: str


@app.get("/payments/quote")
async def payment_quote(plan: str, user: dict = Depends(current_user)):
    """Preview before paying: action is start | extend | upgrade | schedule; 409 if this purchase is refused."""
    if plan not in OFFERED:
        raise HTTPException(400, "Unknown plan.")
    return await payments.quote(user, plan)


@app.post("/payments/checkout")
async def checkout(req: CheckoutReq, user: dict = Depends(current_user)):
    if req.plan not in OFFERED:
        raise HTTPException(400, "Unknown plan.")
    return await payments.init_checkout(user, req.plan)


@app.post("/payments/webhook")
async def webhook(request: Request):
    raw = await request.body()
    if not payments.verify_signature(raw, request.headers.get("x-paystack-signature", "")):
        raise HTTPException(401, "Bad signature.")
    event = json.loads(raw)
    if event.get("event") == "charge.success":
        result = await payments.handle_success(event["data"]["reference"])
        log.info("charge.success %s -> %s", event["data"]["reference"], result)
    elif event.get("event") == "refund.processed":
        data = event.get("data") or {}
        ref = data.get("transaction_reference") or (data.get("transaction") or {}).get("reference")
        done = await revoke_payment(ref) if ref else False
        log.info("refund.processed %s -> %s", ref, "revoked" if done else "nothing to revoke")
    return {"ok": True}


@app.get("/payments/done", response_class=HTMLResponse)
async def payment_done():
    return ("<meta name=viewport content='width=device-width,initial-scale=1'>"
            "<body style='font-family:system-ui;max-width:420px;margin:15vh auto;padding:0 20px'>"
            "<h2>Payment received</h2><p>Go back to Lysten. Your plan updates in a few seconds.</p></body>")
