"""Compare screenshot readers on YOUR screenshots before you switch providers.

Put 30-50 real screenshots in a folder (math, handwriting, dense tables, code, M-Pesa messages, a chart or two).
Optional: next to a screenshot put a text file with the same name (shot1.png -> shot1.txt) holding the text that SHOULD
be read. Then you also get a score per model. Without it you compare the transcripts by eye.

  export OPENROUTER_API_KEY=...   GROQ_API_KEY=...
  python tools/vision_bench.py shots/ \\
    --candidate "or-qwen3.6|https://openrouter.ai/api/v1|OPENROUTER_API_KEY|qwen/qwen3.6-35b-a3b|none" \\
    --candidate "groq-qwen3.8|https://api.groq.com/openai/v1|GROQ_API_KEY|qwen/qwen3.8-27b|none" \\
    --price "or-qwen3.6=0.10,0.90" --price "groq-qwen3.8=0.80,4.00"

A candidate is   label | base URL | NAME of the env var holding the key | model | reasoning (none, low, ... or empty)
It sends exactly what the server sends for a screenshot read (the same prompt), but without streaming.
Writes bench_report.md (side by side) and prints a summary. It spends a little money: one read per image per candidate.
"""
import argparse
import base64
import difflib
import mimetypes
import os
import re
import statistics
import sys
import time

import httpx

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("AUTH_DISABLED", "true")

from app import llm  # noqa: E402
from app.actions import SYSTEM, TRANSCRIBE_ONLY  # noqa: E402

IMAGES = (".png", ".jpg", ".jpeg", ".webp")
NUM = re.compile(r"\d+(?:[.,]\d+)?")


def parse_candidate(spec: str) -> dict:
    parts = [x.strip() for x in spec.split("|")]
    if len(parts) != 5:
        raise SystemExit(f"candidate needs 5 parts label|base|KEY_ENV|model|reasoning, got: {spec}")
    label, base, key_env, model, reasoning = parts
    return {"label": label, "base": base.rstrip("/"), "key_env": key_env, "model": model, "reasoning": reasoning}


def read_one(client: httpx.Client, cand: dict, image_path: str, max_tokens: int) -> dict:
    mime = mimetypes.guess_type(image_path)[0] or "image/jpeg"
    b64 = base64.b64encode(open(image_path, "rb").read()).decode()
    route = llm._route(cand["base"], os.environ.get(cand["key_env"], ""), True)
    payload = {
        "model": cand["model"], "max_tokens": max_tokens, "temperature": 0.3, "stream": False,
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": [
                {"type": "text", "text": TRANSCRIBE_ONLY},
                {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
            ]},
        ],
    }
    payload.update(llm._reasoning_params(route, cand["reasoning"]))
    t0 = time.perf_counter()
    try:
        r = client.post(f"{route.base}/chat/completions", json=payload, headers={"Authorization": f"Bearer {route.key}"}, timeout=120)
    except httpx.HTTPError as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}", "ms": 0}
    ms = round((time.perf_counter() - t0) * 1000)
    if r.status_code != 200:
        return {"ok": False, "error": f"HTTP {r.status_code}: {r.text[:200]}", "ms": ms}
    j = r.json()
    u = j.get("usage") or {}
    text = ((j.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    return {"ok": True, "text": text.strip(), "ms": ms, "tin": u.get("prompt_tokens", 0), "tout": u.get("completion_tokens", 0)}


def score(expected: str, got: str) -> dict:
    """How close the read is. 'numbers' = share of the numbers in the expected text that the read also has."""
    exp_nums = NUM.findall(expected)
    got_nums = set(NUM.findall(got))
    return {
        "similarity": round(difflib.SequenceMatcher(None, " ".join(expected.split()), " ".join(got.split())).ratio() * 100),
        "numbers": round(100 * sum(1 for n in exp_nums if n in got_nums) / len(exp_nums)) if exp_nums else None,
    }


def bench(folder: str, candidates: list[dict], prices: dict, client: httpx.Client, max_tokens: int = 1500) -> tuple[str, list[dict]]:
    files = sorted(f for f in os.listdir(folder) if f.lower().endswith(IMAGES))
    if not files:
        raise SystemExit(f"no images in {folder}")
    stats = {c["label"]: {"ok": 0, "fail": 0, "ms": [], "usd": 0.0, "sim": [], "num": []} for c in candidates}
    md = [f"# Vision reader comparison ({len(files)} images)\n"]
    for f in files:
        path = os.path.join(folder, f)
        expected_path = os.path.splitext(path)[0] + ".txt"
        expected = open(expected_path, encoding="utf-8").read() if os.path.exists(expected_path) else None
        md.append(f"## {f}\n")
        for c in candidates:
            res = read_one(client, c, path, max_tokens)
            st = stats[c["label"]]
            if not res["ok"]:
                st["fail"] += 1
                md.append(f"**{c['label']}**: FAILED, {res['error']}\n")
                continue
            st["ok"] += 1
            st["ms"].append(res["ms"])
            pin, pout = prices.get(c["label"], (0.0, 0.0))
            cost = (res["tin"] * pin + res["tout"] * pout) / 1e6
            st["usd"] += cost
            line = f"**{c['label']}**: {res['ms']} ms, {res['tin']} in / {res['tout']} out tokens"
            if expected:
                sc = score(expected, res["text"])
                st["sim"].append(sc["similarity"])
                if sc["numbers"] is not None:
                    st["num"].append(sc["numbers"])
                line += f", similarity {sc['similarity']}%, numbers found {sc['numbers']}%"
            md.append(line + "\n\n```\n" + res["text"] + "\n```\n")
    summary = []
    for c in candidates:
        st = stats[c["label"]]
        summary.append({
            "label": c["label"], "ok": st["ok"], "fail": st["fail"],
            "median_ms": round(statistics.median(st["ms"])) if st["ms"] else None,
            "usd_per_read": round(st["usd"] / st["ok"], 6) if st["ok"] else None,
            "similarity": round(statistics.mean(st["sim"])) if st["sim"] else None,
            "numbers": round(statistics.mean(st["num"])) if st["num"] else None,
        })
    md.insert(1, "| model | ok | failed | median ms | USD per read | similarity | numbers found |\n|---|---|---|---|---|---|---|\n" + "\n".join(
        f"| {s['label']} | {s['ok']} | {s['fail']} | {s['median_ms']} | {s['usd_per_read']} | {s['similarity']} | {s['numbers']} |" for s in summary) + "\n")
    return "\n".join(md), summary


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("folder")
    ap.add_argument("--candidate", action="append", required=True, help="label|base|KEY_ENV|model|reasoning (repeat)")
    ap.add_argument("--price", action="append", default=[], help='label=in,out  USD per 1M tokens (repeat)')
    ap.add_argument("--max-tokens", type=int, default=1500)
    ap.add_argument("--out", default="bench_report.md")
    a = ap.parse_args()
    cands = [parse_candidate(x) for x in a.candidate]
    prices = {}
    for p in a.price:
        label, vals = p.split("=")
        pin, pout = vals.split(",")
        prices[label.strip()] = (float(pin), float(pout))
    for c in cands:
        if not os.environ.get(c["key_env"]):
            raise SystemExit(f"set {c['key_env']} first (candidate {c['label']})")
    with httpx.Client() as client:
        report, summary = bench(a.folder, cands, prices, client, a.max_tokens)
    open(a.out, "w", encoding="utf-8").write(report)
    for s in summary:
        print(s)
    print(f"\nSide-by-side transcripts: {a.out}")


if __name__ == "__main__":
    main()
