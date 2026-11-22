import json
import logging
import time
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from . import cache, http, payments
from .dev import dev_enabled, router as dev_router
from .actions import ACTIONS, build_messages
from .auth import current_user
from .config import settings
from .db import get_profile
from .limits import PLANS, TIERS, LimitError, consume, refund, remaining
from .llm import complete, stream_chat

log = logging.getLogger("lysten")
SSE = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}


@asynccontextmanager
async def lifespan(_: FastAPI):
    if settings.env == "prod" and settings.auth_disabled:
        raise RuntimeError("AUTH_DISABLED=true is not allowed when ENV=prod")
    if settings.env == "prod" and (settings.dev_mode or settings.dev_fake_llm):
        raise RuntimeError("DEV_MODE and DEV_FAKE_LLM are not allowed when ENV=prod")
    if settings.env == "prod" and not settings.redis_url:
        raise RuntimeError("REDIS_URL is required in production (usage limits must persist)")
    yield
    await http.close()


app = FastAPI(title="Lysten API", lifespan=lifespan)
app.include_router(dev_router)


def sse(obj: dict) -> str:
    return f"data: {json.dumps(obj)}\n\n"


class Msg(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=2000)


class ActReq(BaseModel):
    action: str
    source: Literal["typed", "selection", "screen_ocr", "screen_visual"] = "selection"
    text: str = Field("", max_length=6000)
    instruction: str = Field("", max_length=500)
    language: str = Field("English", max_length=30)
    image_b64: str | None = Field(None, max_length=6_000_000)
    mime: Literal["image/png", "image/jpeg"] = "image/jpeg"
    history: list[Msg] = Field(default_factory=list, max_length=6)


def validate(req: ActReq) -> dict:
    spec = ACTIONS.get(req.action)
    if not spec:
        raise HTTPException(400, "Unknown action.")
    kind = spec["kind"]
    if kind == "image":
        if not req.image_b64:
            raise HTTPException(400, "This action needs a screenshot.")
        req.source = "screen_visual"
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
    return {"ok": True}


@app.get("/plans")
async def plans():
    return {"plans": [{"id": k, **v} for k, v in PLANS.items()], "tiers": TIERS}


@app.get("/me")
async def me(user: dict = Depends(current_user)):
    p = await get_profile(user["id"])
    return {
        "id": user["id"],
        "email": user["email"],
        "tier": p["tier"],
        "dev": dev_enabled(),
        "expires_at": p["expires_at"].isoformat() if p["expires_at"] else None,
        "limits": TIERS[p["tier"]],
        "remaining": await remaining(user["id"], p["tier"]),
    }


@app.post("/v1/act")
async def act(req: ActReq, user: dict = Depends(current_user)):
    validate(req)
    uid = user["id"]
    tier = (await get_profile(uid))["tier"]

    # Cached answers are free and instant.
    ckey = cache.cache_key(req)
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

    try:
        taken = await consume(uid, tier, req.source)
    except LimitError as e:
        return JSONResponse(
            status_code=429,
            content={"detail": {"code": "limit", "counter": e.counter, "limit": e.limit,
                                "period": e.period, "tier": tier}},
        )

    model, messages = build_messages(req)

    async def gen():
        parts: list[str] = []
        t0, first = time.perf_counter(), None
        try:
            async for chunk in stream_chat(model, messages):
                if first is None:
                    first = time.perf_counter() - t0
                parts.append(chunk)
                yield sse({"type": "delta", "t": chunk})
        except Exception:
            log.exception("llm failure")
            await refund(taken)
            yield sse({"type": "error", "message": "The AI is busy right now. Try again in a moment."})
            return
        answer = "".join(parts)
        if not answer.strip():
            await refund(taken)
            yield sse({"type": "error", "message": "No answer came back. Try again."})
            return
        if ckey:
            await cache.put(ckey, answer)
        done = {"type": "done", "cached": False, "tier": tier, "remaining": await remaining(uid, tier)}
        if dev_enabled():
            done["debug"] = {"model": model, "source": req.source, "first_token_ms": round((first or 0) * 1000),
                             "total_ms": round((time.perf_counter() - t0) * 1000), "chars": len(answer)}
        yield sse(done)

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


@app.post("/v1/revision-pack")
async def revision_pack(req: RevisionReq, user: dict = Depends(current_user)):
    uid = user["id"]
    tier = (await get_profile(uid))["tier"]
    try:
        taken = await consume(uid, tier, "selection")
    except LimitError as e:
        return JSONResponse(status_code=429, content={"detail": {"code": "limit", "counter": e.counter,
                            "limit": e.limit, "period": e.period, "tier": tier}})
    material = "\n\n".join(f"Text: {i.text}\nAnswer given: {i.answer}" for i in req.items)
    messages = [
        {"role": "system", "content": "You make revision material from a student's study notes. Output valid JSON only."},
        {"role": "user", "content": f"{REVISION_PROMPTS[req.kind]}\nBase it on these notes:\n---\n{material}\n---"},
    ]
    try:
        raw = await complete(settings.text_model, messages)
        start, end = raw.find("["), raw.rfind("]")
        cards = json.loads(raw[start:end + 1])
        if not isinstance(cards, list) or not cards:
            raise ValueError("empty")
    except Exception:
        log.exception("revision pack failed")
        await refund(taken)
        raise HTTPException(502, "Could not build the revision pack. Try again.")
    return {"kind": req.kind, "cards": cards[:8], "remaining": await remaining(uid, tier)}


class CheckoutReq(BaseModel):
    plan: str


@app.post("/payments/checkout")
async def checkout(req: CheckoutReq, user: dict = Depends(current_user)):
    if req.plan not in PLANS:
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
    return {"ok": True}


@app.get("/payments/done", response_class=HTMLResponse)
async def payment_done():
    return ("<meta name=viewport content='width=device-width,initial-scale=1'>"
            "<body style='font-family:system-ui;max-width:420px;margin:15vh auto;padding:0 20px'>"
            "<h2>Payment received</h2><p>Go back to Lysten. Your plan updates in a few seconds.</p></body>")
