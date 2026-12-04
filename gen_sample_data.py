"""Generate a small sample XAUUSD M5 CSV for a quick smoke test of the backtester."""
import csv
import random
from datetime import datetime, timedelta

random.seed(42)
start = datetime(2024, 1, 2, 0, 0)
price = 2030.0
rows = []
for i in range(2000):
    t = start + timedelta(minutes=5 * i)
    # random walk with slight noise
    change = random.gauss(0, 0.3)
    price += change
    o = price
    h = o + abs(random.gauss(0, 0.4))
    l = o - abs(random.gauss(0, 0.4))
    c = o + random.gauss(0, 0.2)
    h = max(h, o, c)
    l = min(l, o, c)
    rows.append(
        {
            "datetime": t.strftime("%Y.%m.%d %H:%M"),
            "open": round(o, 3),
            "high": round(h, 3),
            "low": round(l, 3),
            "close": round(c, 3),
            "tick_volume": random.randint(50, 300),
            "spread": random.randint(150, 240),
        }
    )

with open("xauusd_m5_sample.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
    w.writeheader()
    w.writerows(rows)
print(f"Wrote {len(rows)} bars to xauusd_m5_sample.csv")
