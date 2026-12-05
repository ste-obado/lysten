import collections
import json
import re
import sys

PRICE = {  # dollars per 1M tokens: (input, output). Fill these in from Groq's pricing page.
    "openai/gpt-oss-20b": (0.0, 0.0),
    "qwen/qwen3.8-27b": (0.0, 0.0),
    "openai/gpt-oss-120b": (0.0, 0.0),
}


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: python cost.py <server.log>", file=sys.stderr)
        return 2

    path = sys.argv[1]
    with open(path, "rb") as fb:
        head = fb.read(2)
    enc = "utf-16" if head in (b"\xff\xfe", b"\xfe\xff") else "utf-8"

    agg = collections.defaultdict(lambda: [0, 0, 0, 0.0])  # calls, in, out, dollars
    dec = json.JSONDecoder()
    with open(path, encoding=enc, errors="ignore") as f:
        text = f.read()

    # PowerShell Tee-Object wraps long lines at the terminal width, splitting JSON across lines.
    for m in re.finditer(r"lysten usage (?=\{)", text):
        chunk = re.sub(r"\r?\n", "", text[m.end():m.end() + 4096])
        try:
            u, _ = dec.raw_decode(chunk)
        except json.JSONDecodeError:
            continue
        pin, pout = PRICE.get(u["model"], (0, 0))
        a = agg[(u["model"], u["src"], u["status"])]
        a[0] += 1
        a[1] += u["in"]
        a[2] += u["out"]
        a[3] += (u["in"] * pin + u["out"] * pout) / 1e6

    if not agg:
        print("No 'lysten usage' lines found in", path)
        return 0

    for (model, src, status), (n, i, o, d) in sorted(agg.items()):
        print(f"{model:24} {src:14} {status:8} calls={n:4} avg_in={i//n:5} avg_out={o//n:5} avg_cost=${d/n:.5f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
