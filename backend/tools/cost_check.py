"""Worst-case cost per plan, from the limits in app/limits.py and the prices you give it.

Run from the backend folder:   python tools/cost_check.py
Lighter, more usual answers:   python tools/cost_check.py --typical
Change an assumption:          python tools/cost_check.py --usd-kes 135 --read-out 900 --vision-out-price 1.0

"Worst case" = the member uses their limits EVERY day of the plan, and the DAILY TOKEN BUDGET (tokens_day) is respected: the budget
stops a member before the action counts do whenever the counts are higher than the budget can pay for. Real members use a small part of this.
Replace the default token numbers with the averages from your own `usage {...}` log lines (the lines tagged "read" are the screenshot read),
then run again. All prices are USD per 1M tokens. Check them against the provider pages before you trust the output.
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("AUTH_DISABLED", "true")

from app.limits import PLANS, TIERS  # noqa: E402

p = argparse.ArgumentParser()
p.add_argument("--usd-kes", type=float, default=130.0, help="KSh per USD")
# What one screen analysis uses: stage 1 (vision model reads) + stage 2 (text model answers).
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


def prices(tier):
    return (a.large_in_price, a.large_out_price) if tier in LARGE else (a.small_in_price, a.small_out_price)


def per_text(tier):
    return usd(a.text_in, a.text_out, *prices(tier))


def per_analysis(tier):
    return usd(a.read_in, a.read_out, a.vision_in_price, a.vision_out_price) + usd(a.solve_in, a.solve_out, *prices(tier))


TEXT_TOK = a.text_in + a.text_out
ANALYSIS_TOK = a.read_in + a.read_out + a.solve_in + a.solve_out


def worst_day(tier, lim):
    """Spend the budget on whatever costs the most per token first, up to each count limit."""
    visual = lim["visual_day"] if lim["visual_day"] is not None else (lim["visual_week"] or 0) / 7
    items = sorted([(per_text(tier) / TEXT_TOK, per_text(tier), TEXT_TOK, lim["text"]),
                    (per_analysis(tier) / ANALYSIS_TOK, per_analysis(tier), ANALYSIS_TOK, visual)], reverse=True)
    budget, cost, n_text, n_vis = lim["tokens_day"], 0.0, 0.0, 0.0
    for _, c, tok, count in items:
        n = min(count, budget / tok)
        budget -= n * tok
        cost += n * c
        if tok == TEXT_TOK:
            n_text = n
        else:
            n_vis = n
    return cost * a.usd_kes, n_text, n_vis, visual


print(f"Per text action:  small {per_text('free') * a.usd_kes:.3f} KSh, large {per_text('max') * a.usd_kes:.3f} KSh")
print(f"Per analysis:     small {per_analysis('free') * a.usd_kes:.3f} KSh, large {per_analysis('max') * a.usd_kes:.3f} KSh\n")
print(f"{'tier':<6}{'limits t/v':>12}{'budget buys':>14}{'worst/day':>11}{'plan':>9}{'worst/plan':>12}{'price':>8}{'margin':>9}")
for tier, lim in TIERS.items():
    day, nt, nv, visual = worst_day(tier, lim)
    head = f"{tier:<6}{lim['text']:>6}/{visual:<5.0f}{nt:>7.0f}/{nv:<6.0f}{day:>7.2f}/day"
    plan = next((pl for pl in PLANS.values() if pl["tier"] == tier and not pl.get("retired")), None)
    if not plan:
        print(f"{head}   (free: no revenue)")
        continue
    total = day * plan["days"]
    keep = plan["kes"] * (1 - a.fees)
    print(f"{head}{plan['days']:>6} d{total:>11.1f}{plan['kes']:>8}{(keep - total) / keep * 100:>8.0f}%")
print("\nlimits t/v = text actions / screen analyses per day.  budget buys = how many of each the daily token budget really allows when")
print("they are used to the maximum.  margin = what is left of the price (after payment fees) in that worst case.")
