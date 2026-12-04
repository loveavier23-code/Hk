"""
XAUUSD Scalper EA - Python logic backtester

Replicates the MQL5 EA logic (EMA cross + RSI filter, SL/TP, trailing, breakeven)
so you can sanity-check signals before running on MT5.

Usage:
    python backtest_xauusd_scalper.py --data xauusd_m5.csv

CSV columns expected (header row):
    datetime,open,high,low,close,tick_volume,spread
    datetime format: 'YYYY.MM.DD HH:MM'  (e.g. '2024.01.01 00:00')
"""
import argparse
import csv
import math
from dataclasses import dataclass
from datetime import datetime
from typing import List, Optional, Tuple


@dataclass
class Bar:
    time: datetime
    open: float
    high: float
    low: float
    close: float
    volume: float
    spread: int  # in points


@dataclass
class Trade:
    side: str          # 'BUY' or 'SELL'
    entry_time: datetime
    entry_price: float
    lot: float
    sl: float
    tp: float
    exit_time: Optional[datetime] = None
    exit_price: Optional[float] = None
    pnl_points: Optional[float] = None
    exit_reason: Optional[str] = None


def ema(values: List[float], period: int) -> List[float]:
    """Simple EMA, returns list aligned with input (None for warmup)."""
    if period <= 0 or not values:
        return [None] * len(values)
    k = 2.0 / (period + 1.0)
    out: List[Optional[float]] = [None] * len(values)
    # seed with SMA of first `period` values
    if len(values) >= period:
        sma = sum(values[:period]) / period
        out[period - 1] = sma
        prev = sma
        for i in range(period, len(values)):
            prev = values[i] * k + prev * (1 - k)
            out[i] = prev
    return out


def rsi(values: List[float], period: int) -> List[float]:
    """Wilder's RSI, returns list aligned with input (None for warmup)."""
    if period <= 0 or len(values) < period + 1:
        return [None] * len(values)
    out: List[Optional[float]] = [None] * len(values)
    gains: List[float] = []
    losses: List[float] = []
    for i in range(1, len(values)):
        change = values[i] - values[i - 1]
        gains.append(max(change, 0.0))
        losses.append(max(-change, 0.0))
    # first avg = simple average of first `period` changes
    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period
    # RSI at index period (0-based) corresponds to values[period]
    rs = avg_gain / avg_loss if avg_loss != 0 else 100.0
    out[period] = 100.0 - (100.0 / (1.0 + rs))
    for i in range(period + 1, len(values)):
        g = gains[i - 1]
        l = losses[i - 1]
        avg_gain = (avg_gain * (period - 1) + g) / period
        avg_loss = (avg_loss * (period - 1) + l) / period
        rs = avg_gain / avg_loss if avg_loss != 0 else 100.0
        out[i] = 100.0 - (100.0 / (1.0 + rs))
    return out


def normalize_price(price: float, digits: int) -> float:
    return round(price, digits)


def normalize_lot(lot: float, min_lot: float, max_lot: float, step: float) -> float:
    if lot < min_lot:
        lot = min_lot
    if lot > max_lot:
        lot = max_lot
    lot = math.floor(lot / step) * step
    if lot < min_lot:
        lot = min_lot
    return round(lot, 2)


def load_csv(path: str) -> List[Bar]:
    bars: List[Bar] = []
    with open(path, newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            bars.append(
                Bar(
                    time=datetime.strptime(row["datetime"], "%Y.%m.%d %H:%M"),
                    open=float(row["open"]),
                    high=float(row["high"]),
                    low=float(row["low"]),
                    close=float(row["close"]),
                    volume=float(row.get("tick_volume", 0) or 0),
                    spread=int(float(row.get("spread", 0))),
                )
            )
    return bars


def backtest(
    bars: List[Bar],
    fast_ema: int = 20,
    slow_ema: int = 50,
    rsi_period: int = 14,
    rsi_ob: int = 70,
    rsi_os: int = 30,
    max_spread: int = 240,
    stop_loss_pts: int = 300,
    take_profit_pts: int = 600,
    trailing_stop_pts: int = 150,
    trailing_step_pts: int = 50,
    break_even_pts: int = 200,
    break_even_plus_pts: int = 20,
    risk_pct: float = 1.0,
    fixed_lot: float = 0.01,
    balance: float = 10000.0,
    digits: int = 3,
    point: float = 0.001,
    tick_value: float = 1.0,
    tick_size: float = 0.001,
    min_lot: float = 0.01,
    max_lot: float = 100.0,
    lot_step: float = 0.01,
    stops_level_pts: int = 0,
) -> Tuple[List[Trade], dict]:
    closes = [b.close for b in bars]
    fast = ema(closes, fast_ema)
    slow = ema(closes, slow_ema)
    rsi_vals = rsi(closes, rsi_period)

    point_val = point
    sl_dist = stop_loss_pts * point_val
    tp_dist = take_profit_pts * point_val
    trail_dist = trailing_stop_pts * point_val
    trail_step = trailing_step_pts * point_val
    be_trig = break_even_pts * point_val
    be_plus = break_even_plus_pts * point_val
    stops_level = stops_level_pts * point_val

    trades: List[Trade] = []
    position: Optional[Trade] = None
    last_bar_time: Optional[datetime] = None

    for i, bar in enumerate(bars):
        # warmup
        if fast[i] is None or slow[i] is None or rsi_vals[i] is None:
            continue

        # new-bar only
        if last_bar_time is not None and bar.time == last_bar_time:
            # still manage open position intraday
            if position is not None:
                position = _manage(position, bar, fast[i], slow[i], rsi_vals[i],
                                   trail_dist, trail_step, be_trig, be_plus,
                                   sl_dist, tp_dist, point_val, stops_level,
                                   bars, i, trades)
            continue
        last_bar_time = bar.time

        # spread filter
        if bar.spread > max_spread:
            # still manage open position
            if position is not None:
                position = _manage(position, bar, fast[i], slow[i], rsi_vals[i],
                                   trail_dist, trail_step, be_trig, be_plus,
                                   sl_dist, tp_dist, point_val, stops_level,
                                   bars, i, trades)
            continue

        # manage open position
        if position is not None:
            position = _manage(position, bar, fast[i], slow[i], rsi_vals[i],
                               trail_dist, trail_step, be_trig, be_plus,
                               sl_dist, tp_dist, point_val, stops_level,
                               bars, i, trades)
            if position is not None and position.exit_time is not None:
                trades.append(position)
                position = None
            if position is not None:
                # still holding, no new entry
                continue

        # one position at a time
        if position is not None:
            continue

        # signal (compare current vs previous bar)
        if i == 0:
            continue
        f_prev, f_cur = fast[i - 1], fast[i]
        s_prev, s_cur = slow[i - 1], slow[i]
        rsi_cur = rsi_vals[i]

        buy_cross = (f_prev <= s_prev) and (f_cur > s_cur)
        sell_cross = (f_prev >= s_prev) and (f_cur < s_cur)
        buy_ok = buy_cross and (rsi_cur < rsi_ob)
        sell_ok = sell_cross and (rsi_cur > rsi_os)

        if not buy_ok and not sell_ok:
            continue

        # lot size
        if risk_pct > 0 and stop_loss_pts > 0:
            risk_money = balance * risk_pct / 100.0
            risk_per_lot = stop_loss_pts * point_val * tick_value / tick_size
            lot = risk_money / risk_per_lot if risk_per_lot > 0 else fixed_lot
        else:
            lot = fixed_lot
        lot = normalize_lot(lot, min_lot, max_lot, lot_step)

        bid = bar.close  # approximation; in MT5 bid/ask differ by spread
        ask = bar.close

        if buy_ok:
            sl = normalize_price(ask - sl_dist, digits)
            tp = normalize_price(ask + tp_dist, digits)
            # validity: SL below ask, respect stops level
            if sl >= ask or (ask - sl) < stops_level:
                continue
            position = Trade("BUY", bar.time, ask, lot, sl, tp)
        elif sell_ok:
            sl = normalize_price(bid + sl_dist, digits)
            tp = normalize_price(bid - tp_dist, digits)
            if sl <= bid or (sl - bid) < stops_level:
                continue
            position = Trade("SELL", bar.time, bid, lot, sl, tp)

    # close any remaining position at last bar close
    if position is not None and position.exit_time is None:
        last = bars[-1]
        px = last.close
        if position.side == "BUY":
            pnl = (px - position.entry_price) / point_val
        else:
            pnl = (position.entry_price - px) / point_val
        position.exit_time = last.time
        position.exit_price = px
        position.pnl_points = pnl
        position.exit_reason = "END_OF_DATA"
        trades.append(position)

    stats = _compute_stats(trades, point_val)
    return trades, stats


def _manage(
    position: Trade,
    bar: Bar,
    fast_cur: float,
    slow_cur: float,
    rsi_cur: float,
    trail_dist: float,
    trail_step: float,
    be_trig: float,
    be_plus: float,
    sl_dist: float,
    tp_dist: float,
    point_val: float,
    stops_level: float,
    bars,
    idx: int,
    trades: List[Trade],
) -> Optional[Trade]:
    """Returns position (possibly modified) or None if closed."""
    open_price = position.entry_price
    sl = position.sl
    tp = position.tp
    bid = bar.close
    ask = bar.close

    new_sl = sl

    # breakeven
    if be_trig > 0:
        if position.side == "BUY":
            if bid - open_price >= be_trig:
                new_sl = normalize_price(open_price + be_plus, 3)
        else:
            if open_price - ask >= be_trig:
                new_sl = normalize_price(open_price - be_plus, 3)
        if new_sl != sl and _sl_valid(position.side, new_sl, bid, ask, stops_level):
            position.sl = new_sl
            sl = new_sl
            return position  # breakeven takes priority, keep holding

    # trailing stop
    if trail_dist > 0:
        if position.side == "BUY":
            if bid - open_price > trail_dist:
                new_sl = normalize_price(bid - trail_dist, 3)
                if sl == 0 or new_sl > sl + trail_step:
                    position.sl = new_sl
        else:
            if open_price - ask > trail_dist:
                new_sl = normalize_price(ask + trail_dist, 3)
                if sl == 0 or new_sl < sl - trail_step:
                    position.sl = new_sl

    # check SL/TP hit using bar high/low
    hit = _check_exit(position, bar)
    if hit:
        exit_price, reason = hit
        position.exit_time = bar.time
        position.exit_price = exit_price
        if position.side == "BUY":
            position.pnl_points = (exit_price - position.entry_price) / point_val
        else:
            position.pnl_points = (position.entry_price - exit_price) / point_val
        position.exit_reason = reason
        return position  # closed; caller appends to trades
    return position


def _sl_valid(side: str, sl: float, bid: float, ask: float, stops_level: float) -> bool:
    if side == "BUY":
        if sl >= ask:
            return False
        if ask - sl < stops_level:
            return False
    else:
        if sl <= bid:
            return False
        if sl - bid < stops_level:
            return False
    return True


def _check_exit(position: Trade, bar: Bar) -> Optional[Tuple[float, str]]:
    if position.side == "BUY":
        if bar.low <= position.sl:
            return position.sl, "SL"
        if bar.high >= position.tp:
            return position.tp, "TP"
    else:
        if bar.high >= position.sl:
            return position.sl, "SL"
        if bar.low <= position.tp:
            return position.tp, "TP"
    return None


def _compute_stats(trades: List[Trade], point_val: float) -> dict:
    if not trades:
        return {"trades": 0}
    wins = [t for t in trades if t.pnl_points and t.pnl_points > 0]
    losses = [t for t in trades if t.pnl_points and t.pnl_points < 0]
    gross_profit = sum(t.pnl_points for t in wins)
    gross_loss = sum(abs(t.pnl_points) for t in losses)
    net = gross_profit - gross_loss
    win_rate = len(wins) / len(trades) * 100
    avg_win = gross_profit / len(wins) if wins else 0
    avg_loss = gross_loss / len(losses) if losses else 0
    pf = gross_profit / gross_loss if gross_loss > 0 else float("inf")
    return {
        "trades": len(trades),
        "wins": len(wins),
        "losses": len(losses),
        "win_rate_pct": round(win_rate, 2),
        "net_points": round(net, 1),
        "gross_profit_points": round(gross_profit, 1),
        "gross_loss_points": round(gross_loss, 1),
        "profit_factor": round(pf, 2),
        "avg_win_points": round(avg_win, 1),
        "avg_loss_points": round(avg_loss, 1),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True, help="CSV with OHLCV+spread")
    ap.add_argument("--digits", type=int, default=3)
    ap.add_argument("--point", type=float, default=0.001)
    ap.add_argument("--max-spread", type=int, default=240)
    ap.add_argument("--sl", type=int, default=300)
    ap.add_argument("--tp", type=int, default=600)
    ap.add_argument("--trail", type=int, default=150)
    ap.add_argument("--trail-step", type=int, default=50)
    ap.add_argument("--be", type=int, default=200)
    ap.add_argument("--be-plus", type=int, default=20)
    ap.add_argument("--risk-pct", type=float, default=1.0)
    ap.add_argument("--fixed-lot", type=float, default=0.01)
    ap.add_argument("--balance", type=float, default=10000.0)
    ap.add_argument("--fast", type=int, default=20)
    ap.add_argument("--slow", type=int, default=50)
    ap.add_argument("--rsi", type=int, default=14)
    ap.add_argument("--rsi-ob", type=int, default=70)
    ap.add_argument("--rsi-os", type=int, default=30)
    args = ap.parse_args()

    bars = load_csv(args.data)
    print(f"Loaded {len(bars)} bars from {bars[0].time} to {bars[-1].time}")

    trades, stats = backtest(
        bars,
        fast_ema=args.fast,
        slow_ema=args.slow,
        rsi_period=args.rsi,
        rsi_ob=args.rsi_ob,
        rsi_os=args.rsi_os,
        max_spread=args.max_spread,
        stop_loss_pts=args.sl,
        take_profit_pts=args.tp,
        trailing_stop_pts=args.trail,
        trailing_step_pts=args.trail_step,
        break_even_pts=args.be,
        break_even_plus_pts=args.be_plus,
        risk_pct=args.risk_pct,
        fixed_lot=args.fixed_lot,
        balance=args.balance,
        digits=args.digits,
        point=args.point,
    )

    print("\n=== Results ===")
    for k, v in stats.items():
        print(f"  {k}: {v}")

    print("\n=== First 10 trades ===")
    for t in trades[:10]:
        print(
            f"  {t.entry_time} {t.side} lot={t.lot} entry={t.entry_price} "
            f"SL={t.sl} TP={t.tp} -> {t.exit_time} {t.exit_price} "
            f"{t.exit_reason} pnl={t.pnl_points}pts"
        )

    if len(trades) > 10:
        print(f"  ... ({len(trades) - 10} more trades)")


if __name__ == "__main__":
    main()
