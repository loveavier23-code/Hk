/**
 * XAUUSD Scalper EA - JavaScript logic backtester
 * Replicates the MQL5 EA logic (EMA cross + RSI filter, SL/TP, trailing, breakeven).
 *
 * Usage:
 *   node backtest_xauusd_scalper.mjs --data xauusd_m5.csv
 *
 * CSV columns (header row):
 *   datetime,open,high,low,close,tick_volume,spread
 *   datetime format: 'YYYY.MM.DD HH:MM'
 */
import fs from "fs";

const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const dataPath = getArg("data", null);
if (!dataPath) {
  console.error("Usage: node backtest_xauusd_scalper.mjs --data xauusd_m5.csv");
  process.exit(1);
}

const PARSE = (s) => {
  const [d, t] = s.split(" ");
  const [Y, M, D] = d.split(".").map(Number);
  const [H, Min] = t.split(":").map(Number);
  return new Date(Y, M - 1, D, H, Min);
};

const parseCSV = (text) => {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const header = lines[0].split(",").map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = lines[i].split(",");
    const obj = {};
    for (let j = 0; j < header.length; j++) obj[header[j]] = vals[j] ? vals[j].trim() : "";
    rows.push(obj);
  }
  return rows;
};

const rows = parseCSV(fs.readFileSync(dataPath, "utf8"));

const bars = rows.map((r) => ({
  time: PARSE(r.datetime),
  open: parseFloat(r.open),
  high: parseFloat(r.high),
  low: parseFloat(r.low),
  close: parseFloat(r.close),
  volume: parseFloat(r.tick_volume || 0),
  spread: parseInt(r.spread || 0, 10),
}));

console.log(
  `Loaded ${bars.length} bars from ${bars[0].time.toISOString()} to ${bars[bars.length - 1].time.toISOString()}`
);

/* ---------- indicators ---------- */
const ema = (values, period) => {
  const out = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  const k = 2 / (period + 1);
  let sma = 0;
  for (let i = 0; i < period; i++) sma += values[i];
  sma /= period;
  out[period - 1] = sma;
  let prev = sma;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
};

const rsi = (values, period) => {
  const out = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period + 1) return out;
  const gains = [];
  const losses = [];
  for (let i = 1; i < values.length; i++) {
    const ch = values[i] - values[i - 1];
    gains.push(Math.max(ch, 0));
    losses.push(Math.max(-ch, 0));
  }
  let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
  out[period] = 100 - 100 / (1 + rs);
  for (let i = period + 1; i < values.length; i++) {
    avgGain = (avgGain * (period - 1) + gains[i - 1]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i - 1]) / period;
    const rs2 = avgLoss === 0 ? 100 : avgGain / avgLoss;
    out[i] = 100 - 100 / (1 + rs2);
  }
  return out;
};

const normPrice = (p, digits) => Math.round(p * 10 ** digits) / 10 ** digits;
const normLot = (lot, minLot, maxLot, step) => {
  if (lot < minLot) lot = minLot;
  if (lot > maxLot) lot = maxLot;
  lot = Math.floor(lot / step) * step;
  if (lot < minLot) lot = minLot;
  return Math.round(lot * 100) / 100;
};

/* ---------- parameters (match MQL5 inputs) ---------- */
const P = {
  fastEMA: parseInt(getArg("fast", 20), 10),
  slowEMA: parseInt(getArg("slow", 50), 10),
  rsiPeriod: parseInt(getArg("rsi", 14), 10),
  rsiOB: parseInt(getArg("rsi-ob", 70), 10),
  rsiOS: parseInt(getArg("rsi-os", 30), 10),
  maxSpread: parseInt(getArg("max-spread", 240), 10),
  stopLossPts: parseInt(getArg("sl", 300), 10),
  takeProfitPts: parseInt(getArg("tp", 600), 10),
  trailingStopPts: parseInt(getArg("trail", 150), 10),
  trailingStepPts: parseInt(getArg("trail-step", 50), 10),
  breakEvenPts: parseInt(getArg("be", 200), 10),
  breakEvenPlusPts: parseInt(getArg("be-plus", 20), 10),
  riskPct: parseFloat(getArg("risk-pct", 1.0)),
  fixedLot: parseFloat(getArg("fixed-lot", 0.01)),
  balance: parseFloat(getArg("balance", 10000)),
  digits: parseInt(getArg("digits", 3), 10),
  point: parseFloat(getArg("point", 0.001)),
  tickValue: parseFloat(getArg("tick-value", 1.0)),
  tickSize: parseFloat(getArg("tick-size", 0.001)),
  minLot: parseFloat(getArg("min-lot", 0.01)),
  maxLot: parseFloat(getArg("max-lot", 100.0)),
  lotStep: parseFloat(getArg("lot-step", 0.01)),
  stopsLevelPts: parseInt(getArg("stops-level", 0), 10),
};

const closes = bars.map((b) => b.close);
const fastEMA = ema(closes, P.fastEMA);
const slowEMA = ema(closes, P.slowEMA);
const rsiVals = rsi(closes, P.rsiPeriod);

const slDist = P.stopLossPts * P.point;
const tpDist = P.takeProfitPts * P.point;
const trailDist = P.trailingStopPts * P.point;
const trailStep = P.trailingStepPts * P.point;
const beTrig = P.breakEvenPts * P.point;
const bePlus = P.breakEvenPlusPts * P.point;
const stopsLevel = P.stopsLevelPts * P.point;

const trades = [];
let position = null;
let lastBarTime = null;

const slValid = (side, sl, bid, ask) => {
  if (side === "BUY") {
    if (sl >= ask) return false;
    if (ask - sl < stopsLevel) return false;
  } else {
    if (sl <= bid) return false;
    if (sl - bid < stopsLevel) return false;
  }
  return true;
};

const checkExit = (pos, bar) => {
  if (pos.side === "BUY") {
    if (bar.low <= pos.sl) return [pos.sl, "SL"];
    if (bar.high >= pos.tp) return [pos.tp, "TP"];
  } else {
    if (bar.high >= pos.sl) return [pos.sl, "SL"];
    if (bar.low <= pos.tp) return [pos.tp, "TP"];
  }
  return null;
};

const manage = (pos, bar, i) => {
  const openPrice = pos.entry_price;
  let sl = pos.sl;
  const tp = pos.tp;
  const bid = bar.close;
  const ask = bar.close;
  let newSl = sl;

  // breakeven
  if (P.breakEvenPts > 0) {
    if (pos.side === "BUY") {
      if (bid - openPrice >= beTrig) newSl = normPrice(openPrice + bePlus, P.digits);
    } else {
      if (openPrice - ask >= beTrig) newSl = normPrice(openPrice - bePlus, P.digits);
    }
    if (newSl !== sl && slValid(pos.side, newSl, bid, ask)) {
      pos.sl = newSl;
      sl = newSl;
      return pos;
    }
  }

  // trailing
  if (P.trailingStopPts > 0) {
    if (pos.side === "BUY") {
      if (bid - openPrice > trailDist) {
        newSl = normPrice(bid - trailDist, P.digits);
        if (sl === 0 || newSl > sl + trailStep) pos.sl = newSl;
      }
    } else {
      if (openPrice - ask > trailDist) {
        newSl = normPrice(ask + trailDist, P.digits);
        if (sl === 0 || newSl < sl - trailStep) pos.sl = newSl;
      }
    }
  }

  const hit = checkExit(pos, bar);
  if (hit) {
    const [exitPx, reason] = hit;
    pos.exit_time = bar.time;
    pos.exit_price = exitPx;
    pos.pnl_points =
      pos.side === "BUY"
        ? (exitPx - pos.entry_price) / P.point
        : (pos.entry_price - exitPx) / P.point;
    pos.exit_reason = reason;
    return pos;
  }
  return pos;
};

for (let i = 0; i < bars.length; i++) {
  const bar = bars[i];
  if (fastEMA[i] == null || slowEMA[i] == null || rsiVals[i] == null) continue;

  const sameBar = lastBarTime !== null && bar.time.getTime() === lastBarTime.getTime();

  // spread filter
  if (bar.spread > P.maxSpread) {
    if (position) {
      position = manage(position, bar, i);
      if (position && position.exit_time) {
        trades.push(position);
        position = null;
      }
    }
    continue;
  }

  lastBarTime = bar.time;

  if (position) {
    position = manage(position, bar, i);
    if (position && position.exit_time) {
      trades.push(position);
      position = null;
    }
    if (position) continue;
  }

  if (i === 0) continue;

  const fPrev = fastEMA[i - 1];
  const fCur = fastEMA[i];
  const sPrev = slowEMA[i - 1];
  const sCur = slowEMA[i];
  const rCur = rsiVals[i];

  const buyCross = fPrev <= sPrev && fCur > sCur;
  const sellCross = fPrev >= sPrev && fCur < sCur;
  const buyOk = buyCross && rCur < P.rsiOB;
  const sellOk = sellCross && rCur > P.rsiOS;

  if (!buyOk && !sellOk) continue;

  // lot size
  let lot;
  if (P.riskPct > 0 && P.stopLossPts > 0) {
    const riskMoney = (P.balance * P.riskPct) / 100;
    const riskPerLot = (P.stopLossPts * P.point * P.tickValue) / P.tickSize;
    lot = riskPerLot > 0 ? riskMoney / riskPerLot : P.fixedLot;
  } else {
    lot = P.fixedLot;
  }
  lot = normLot(lot, P.minLot, P.maxLot, P.lotStep);

  const bid = bar.close;
  const ask = bar.close;

  if (buyOk) {
    const sl = normPrice(ask - slDist, P.digits);
    const tp = normPrice(ask + tpDist, P.digits);
    if (sl >= ask || ask - sl < stopsLevel) continue;
    position = {
      side: "BUY",
      entry_time: bar.time,
      entry_price: ask,
      lot,
      sl,
      tp,
    };
  } else if (sellOk) {
    const sl = normPrice(bid + slDist, P.digits);
    const tp = normPrice(bid - tpDist, P.digits);
    if (sl <= bid || sl - bid < stopsLevel) continue;
    position = {
      side: "SELL",
      entry_time: bar.time,
      entry_price: bid,
      lot,
      sl,
      tp,
    };
  }
}

// close remaining at last bar
if (position && !position.exit_time) {
  const last = bars[bars.length - 1];
  const px = last.close;
  position.exit_time = last.time;
  position.exit_price = px;
  position.pnl_points =
    position.side === "BUY"
      ? (px - position.entry_price) / P.point
      : (position.entry_price - px) / P.point;
  position.exit_reason = "END_OF_DATA";
  trades.push(position);
}

/* ---------- stats ---------- */
const wins = trades.filter((t) => t.pnl_points > 0);
const losses = trades.filter((t) => t.pnl_points < 0);
const grossProfit = wins.reduce((a, b) => a + b.pnl_points, 0);
const grossLoss = losses.reduce((a, b) => a + Math.abs(b.pnl_points), 0);
const net = grossProfit - grossLoss;
const winRate = (wins.length / trades.length) * 100;
const avgWin = grossProfit / wins.length || 0;
const avgLoss = grossLoss / losses.length || 0;
const pf = grossLoss > 0 ? grossProfit / grossLoss : Infinity;

console.log("\n=== Results ===");
console.log(`  trades:       ${trades.length}`);
console.log(`  wins:         ${wins.length}`);
console.log(`  losses:       ${losses.length}`);
console.log(`  win_rate:     ${winRate.toFixed(2)}%`);
console.log(`  net_points:   ${net.toFixed(1)}`);
console.log(`  gross_profit: ${grossProfit.toFixed(1)} pts`);
console.log(`  gross_loss:   ${grossLoss.toFixed(1)} pts`);
console.log(`  profit_factor:${pf.toFixed(2)}`);
console.log(`  avg_win:      ${avgWin.toFixed(1)} pts`);
console.log(`  avg_loss:     ${avgLoss.toFixed(1)} pts`);

console.log("\n=== First 10 trades ===");
for (const t of trades.slice(0, 10)) {
  console.log(
    `  ${t.entry_time.toISOString()} ${t.side.padEnd(5)} lot=${String(t.lot).padStart(5)} entry=${t.entry_price.toFixed(3)} SL=${t.sl.toFixed(3)} TP=${t.tp.toFixed(3)} -> ${t.exit_time.toISOString()} ${t.exit_price.toFixed(3)} ${t.exit_reason.padEnd(10)} pnl=${t.pnl_points.toFixed(1)}pts`
  );
}
if (trades.length > 10) {
  console.log(`  ... (${trades.length - 10} more trades)`);
}
