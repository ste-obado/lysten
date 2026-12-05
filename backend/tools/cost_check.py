"""Worst-case cost per plan, from the limits in app/limits.py and the prices you give it.

Run from the backend folder:   python tools/cost_check.py
Lighter, more usual answers:   python tools/cost_check.py --typical
Change an assumption:          python tools/cost_check.py --usd-kes 135 --read-out 900 --vision-out-price 1.0

"Worst case" = the member uses EVERY limit EVERY day of the plan. Real members use a small part of that.
Replace the default token numbers with the averages from your own `usage {...}` log lines (look at the
lines tagged "read" for the screenshot read, and the normal lines for answers), then re-run.
All prices are USD per 1M tokens. Check them against the provider pages before you trust the output.
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("AUTH_DISABLED", "true")

from app.limits import PLANS, TIERS  # noqa: E402

p = argparse.ArgumentParser()
p.add_argument("--usd-kes", type=float, default=130.0, help="KSh per USD")
# What one screenshot analysis uses: stage 1 (vision model reads) + stage 2 (text model answers).
p.add_argument("--read-in", type=int, default=3500, help="tokens in for the read (image + prompt)")
p.add_argument("--read-out", type=int, default=700, help="tokens out for the read (the transcript)")
p.add_argument("--solve-in", type=int, default=1800)
p.add_argument("--solve-out", type=int, default=2200, help="includes hidden reasoning")
# One text action.
p.add_argument("--text-in", type=int, default=600)
p.add_argument("--text-out", type=int, default=900, help="includes hidden reasoning")
# Prices, USD per 1M tokens (in, out).
p.add_argument("--vision-in-price", type=float, default=0.10)
p.add_argument("--vision-out-price", type=float, default=0.90)
p.add_argument("--small-in-price", type=float, default=0.10, help="gpt-oss-20b")
p.add_argument("--small-out-price", type=float, default=0.50)
p.add_argument("--large-in-price", type=float, default=0.15, help="gpt-oss-120b")
p.add_argument("--large-out-price", type=float, default=0.60)
p.add_argument("--typical", action="store_true", help="lighter token numbers (a normal answer instead of a long one)")
p.add_argument("--fees", type=float, default=0.02, help="payment fee share of the price (Paystack ~1.5-3.5%%)")
a = p.parse_args()
if a.typical:
    a.read_in, a.read_out, a.solve_in, a.solve_out, a.text_in, a.text_out = 2500, 500, 1500, 1500, 500, 500

LARGE = {"max", "pro"}  # tiers that answer with the large text model


def usd(tin, tout, pin, pout):
    return (tin * pin + tout * pout) / 1e6


def per_text(tier):
    pin, pout = (a.large_in_price, a.large_out_price) if tier in LARGE else (a.small_in_price, a.small_out_price)
    return usd(a.text_in, a.text_out, pin, pout)


def per_analysis(tier):
    pin, pout = (a.large_in_price, a.large_out_price) if tier in LARGE else (a.small_in_price, a.small_out_price)
    return usd(a.read_in, a.read_out, a.vision_in_price, a.vision_out_price) + usd(a.solve_in, a.solve_out, pin, pout)


print(f"Per text action:  small {per_text('free') * a.usd_kes:.3f} KSh, large {per_text('max') * a.usd_kes:.3f} KSh")
print(f"Per analysis:     small {per_analysis('free') * a.usd_kes:.3f} KSh, large {per_analysis('max') * a.usd_kes:.3f} KSh\n")
print(f"{'tier':<6}{'text':>5}{'visual':>8}{'worst/day':>11}{'plan':>10}{'worst/plan':>12}{'price':>8}{'margin':>9}")
for tier, lim in TIERS.items():
    visual = lim["visual_day"] if lim["visual_day"] is not None else (lim["visual_week"] or 0) / 7
    day = (lim["text"] * per_text(tier) + visual * per_analysis(tier)) * a.usd_kes
    plan = next((pl for pl in PLANS.values() if pl["tier"] == tier and not pl.get("retired")), None)
    if not plan:
        print(f"{tier:<6}{lim['text']:>5}{visual:>8.1f}{day:>10.2f} /day   (free: no revenue)")
        continue
    total = day * plan["days"]
    keep = plan["kes"] * (1 - a.fees)
    print(f"{tier:<6}{lim['text']:>5}{visual:>8.1f}{day:>10.2f} /day{plan['days']:>5} d{total:>11.1f}{plan['kes']:>8}{(keep - total) / keep * 100:>8.0f}%")
print("\nmargin = what is left of the price (after payment fees) if the member maxes every limit every day.")
