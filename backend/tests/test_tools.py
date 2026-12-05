import json
import os
import sys

import httpx

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))
import vision_bench  # noqa: E402


def test_bench_compares_candidates_and_scores_against_expected_text(tmp_path, monkeypatch):
    (tmp_path / "a.png").write_bytes(b"\x89PNG" + b"0" * 20)
    (tmp_path / "a.txt").write_text("Profit Ksh 50 and Ksh 30. 200 hours")
    monkeypatch.setenv("K1", "key-one")
    monkeypatch.setenv("K2", "key-two")
    seen = []

    def handler(req):
        body = json.loads(req.content)
        seen.append((req.url.host, req.headers["authorization"], body))
        if req.url.host == "bad.example":
            return httpx.Response(500, text="boom")
        text = "Profit Ksh 50 and Ksh 30. 200 hours" if req.url.host == "good.example" else "Profit Ksh 80 and Ksh 30."
        return httpx.Response(200, json={"choices": [{"message": {"content": text}}], "usage": {"prompt_tokens": 1000, "completion_tokens": 100}})

    cands = [vision_bench.parse_candidate(s) for s in (
        "good|https://good.example/v1|K1|m1|none", "worse|https://worse.example/v1|K2|m2|", "bad|https://bad.example/v1|K2|m3|none")]
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        report, summary = vision_bench.bench(str(tmp_path), cands, {"good": (0.10, 0.90)}, client)
    by = {s["label"]: s for s in summary}
    assert by["good"]["similarity"] == 100 and by["good"]["numbers"] == 100
    assert by["worse"]["numbers"] < 100  # it misread "50" as "80"
    assert by["bad"]["fail"] == 1 and by["bad"]["ok"] == 0
    assert by["good"]["usd_per_read"] == round((1000 * 0.10 + 100 * 0.90) / 1e6, 6)
    assert "FAILED" in report and "a.png" in report
    # the same prompt the server uses, the right key for each provider, and the reasoning setting in each dialect
    assert [s[1] for s in seen] == ["Bearer key-one", "Bearer key-two", "Bearer key-two"]
    assert "Do NOT answer" in seen[0][2]["messages"][-1]["content"][0]["text"]
    assert seen[0][2]["reasoning_effort"] == "none" and "reasoning_effort" not in seen[1][2]
