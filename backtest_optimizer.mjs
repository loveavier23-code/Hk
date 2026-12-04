/**
 * XAUUSD Scalper EA - Enhanced backtester + grid-search optimizer
 * Replicates MQL5 EA logic with intra-bar SL/TP simulation, spread modeling,
 * drawdown tracking, and parameter optimization.
 *
 * CSV columns: datetime,open,high,low,close,tick_volume,spread
 *   datetime: 'YYYY.MM.DD HH:MM'
 *
 * Usage:
 *   node backtest_optimizer.mjs --data xauusd_m5_1yr.csv [--optimize] [--limit N]
 *
 * Without --optimize: runs a single backtest with CLI params.
 * With --optimize: grid-searches fast/slow EMA, SL, TP, RSI levels, trailing.
 */

import fs from "fs";

const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const hasArg = (name) => args.includes(`--${name}`);

const dataPath = getArg("data", null);
if (!dataPath) {
  console.error("Usage: node backtest_optimizer.mjs --data xauusd_m5_1yr.csv [--optimize]");
  process.exit(1);
}

const OPTIMIZE = hasArg("optimize");
const LIMIT = getArg("limit", null); // max bars to read (for quick smoke tests)

const PARSE = (s) => {
  const [d, t] = s.trim().split(" ");
  const [Y, M, D] = d.split(".").map(Number);
  const [H, Min] = t.split(":").map(Number);
  return new Date(Y, M - 1, D, H, Min);
};

const parseCSV = (text) => {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const header = lines[0].split(",").map((h) => h.trim());
  const rows = [];
  const max = LIMIT ? parseInt(LIMIT, 10) : lines.length - 1;
  for (let i = 1; i < lines.length && rows.length < max; i++) {
    const vals = lines[i].split(",");
    const obj = {};
    for (let j = 0; j < header.length; j++) obj[header[j]] = vals[j] ? vals[j].trim() : "";
    rows.push(obj);
  }
  return rows;
};

const raw = fs.readFileSync(dataPath, "utf8");
const rows = parseCSV(raw);

const bars = rows.map((r) => ({
  time: PARSE(r.datetime),
  open: parseFloat(r.open),
  high: parseFloat(r.high),
  low: parseFloat(r.low),
  close: parseFloat(r.close),
  volume: parseFloat(r.tick_volume || 0),
  spread: parseInt(r.spread || 0, 10),
}));

if (bars.length === 0) {
  console.error("No bars loaded.");
  process.exit(1);
}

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

/* ---------- session helpers (server time, bar.time) ---------- */
const getHour = (d) => d.getUTCHours(); // treat bar.time as server/UTC
const isLondon = (h) => h >= 7 && h < 16;      // 07:00-16:00 server
const isNY = (h) => h >= 12 && h < 21;         // 12:00-21:00 server
const isOverlap = (h) => h >= 12 && h < 16;    // London/NY overlap
const isAsian = (h) => h >= 0 && h < 7;        // quiet Asian

/* ---------- backtest core ---------- */
const runBacktest = (p, bars) => {
  const closes = bars.map((b) => b.close);
  const fastEMA = ema(closes, p.fastEMA);
  const slowEMA = ema(closes, p.slowEMA);
  const rsiVals = rsi(closes, p.rsiPeriod);

  const slDist = p.stopLossPts * p.point;
  const tpDist = p.takeProfitPts * p.point;
  const trailDist = p.trailingStopPts * p.point;
  const trailStep = p.trailingStepPts * p.point;
  const beTrig = p.breakEvenPts * p.point;
  const bePlus = p.breakEvenPlusPts * p.point;
  const stopsLevel = p.stopsLevelPts * p.point;

  const trades = [];
  let position = null;
  let lastBarTime = null;
  let dailyTrades = 0;
  let lastDay = null;
  let equity = p.balance;
  let peakEquity = p.balance;
  let maxDrawdown = 0;
  let dailyPnl = 0;
  let lastDailyReset = null;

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

  const resetDailyIfNewDay = (bar) => {
    const day = bar.time.getUTCDay() * 100000000 + bar.time.getUTCDate();
    if (lastDay !== day) {
      lastDay = day;
      dailyTrades = 0;
      dailyPnl = 0;
      lastDailyReset = bar.time;
    }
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

    // --- Breakeven ---
    if (p.breakEvenPts > 0) {
      if (pos.side === "BUY") {
        if (bid - openPrice >= beTrig) newSl = normPrice(openPrice + bePlus, p.digits);
      } else {
        if (openPrice - ask >= beTrig) newSl = normPrice(openPrice - bePlus, p.digits);
      }
      if (newSl !== sl && slValid(pos.side, newSl, bid, ask)) {
        pos.sl = newSl;
        sl = newSl;
        return pos;
      }
    }

    // --- Trailing stop ---
    if (p.trailingStopPts > 0) {
      if (pos.side === "BUY") {
        if (bid - openPrice > trailDist) {
          newSl = normPrice(bid - trailDist, p.digits);
          if (sl === 0 || newSl > sl + trailStep) pos.sl = newSl;
        }
      } else {
        if (openPrice - ask > trailDist) {
          newSl = normPrice(ask + trailDist, p.digits);
          if (sl === 0 || newSl < sl - trailStep) pos.sl = newSl;
        }
      }
    }

    const hit = checkExit(pos, bar);
    if (hit) {
      const [exitPx, reason] = hit;
      pos.exit_time = bar.time;
      pos.exit_price = exitPx;
      const pts =
        pos.side === "BUY"
          ? (exitPx - pos.entry_price) / p.point
          : (pos.entry_price - exitPx) / p.point;
      pos.pnl_points = pts;
      pos.pnl_money = pts * p.point * p.tickValue * pos.lot;
      pos.exit_reason = reason;
      return pos;
    }
    return pos;
  };

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (fastEMA[i] == null || slowEMA[i] == null || rsiVals[i] == null) continue;

    resetDailyIfNewDay(bar);

    const sameBar = lastBarTime !== null && bar.time.getTime() === lastBarTime.getTime();

    // --- Spread filter ---
    if (bar.spread > p.maxSpread) {
      if (position) {
        position = manage(position, bar, i);
        if (position && position.exit_time) {
          const closed = position;
          trades.push(closed);
          position = null;
          equity += closed.pnl_money || 0;
          peakEquity = Math.max(peakEquity, equity);
          maxDrawdown = Math.max(maxDrawdown, peakEquity - equity);
        }
      }
      continue;
    }

    lastBarTime = bar.time;

    // --- Manage open position ---
    if (position) {
      position = manage(position, bar, i);
      if (position && position.exit_time) {
        const closed = position;
        trades.push(closed);
        equity += closed.pnl_money || 0;
        dailyPnl += closed.pnl_money || 0;
        dailyTrades++;
        peakEquity = Math.max(peakEquity, equity);
        maxDrawdown = Math.max(maxDrawdown, peakEquity - equity);
        position = null;
      }
      if (position) continue;
    }

    // --- Daily circuit breakers ---
    if (p.dailyMaxLoss > 0 && dailyPnl <= -p.dailyMaxLoss) continue;
    if (p.dailyProfitTarget > 0 && dailyPnl >= p.dailyProfitTarget) continue;
    if (p.maxTradesPerDay > 0 && dailyTrades >= p.maxTradesPerDay) continue;

    // --- Session filter ---
    const h = getHour(bar.time);
    if (p.sessionFilter === "overlap" && !isOverlap(h)) continue;
    if (p.sessionFilter === "london" && !isLondon(h)) continue;
    if (p.sessionFilter === "ny" && !isNY(h)) continue;
    if (p.sessionFilter === "no_asian" && isAsian(h)) continue;

    if (i === 0) continue;

    // --- Signal ---
    const fPrev = fastEMA[i - 1];
    const fCur = fastEMA[i];
    const sPrev = slowEMA[i - 1];
    const sCur = slowEMA[i];
    const rCur = rsiVals[i];

    const buyCross = fPrev <= sPrev && fCur > sCur;
    const sellCross = fPrev >= sPrev && fCur < sCur;
    const buyOk = buyCross && rCur < p.rsiOB;
    const sellOk = sellCross && rCur > p.rsiOS;

    if (!buyOk && !sellOk) continue;

    // --- Cooldown: no new entry within cooldownMin of last exit ---
    if (p.cooldownMin > 0 && trades.length > 0) {
      const lastExit = trades[trades.length - 1].exit_time;
      if (lastExit && bar.time.getTime() - lastExit.getTime() < p.cooldownMin * 60000) continue;
    }

    // --- Lot size ---
    let lot;
    if (p.riskPct > 0 && p.stopLossPts > 0) {
      const riskMoney = (p.balance * p.riskPct) / 100;
      const riskPerLot = (p.stopLossPts * p.point * p.tickValue) / p.tickSize;
      lot = riskPerLot > 0 ? riskMoney / riskPerLot : p.fixedLot;
    } else {
      lot = p.fixedLot;
    }
    lot = normLot(lot, p.minLot, p.maxLot, p.lotStep);

    const bid = bar.close;
    const ask = bar.close;

    if (buyOk) {
      const sl = normPrice(ask - slDist, p.digits);
      const tp = normPrice(ask + tpDist, p.digits);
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
      const sl = normPrice(bid + slDist, p.digits);
      const tp = normPrice(bid - tpDist, p.digits);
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
    const pts =
      position.side === "BUY"
        ? (px - position.entry_price) / p.point
        : (position.entry_price - px) / p.point;
    position.pnl_points = pts;
    position.pnl_money = pts * p.point * p.tickValue * position.lot;
    position.exit_reason = "END_OF_DATA";
    trades.push(position);
    equity += position.pnl_money;
  }

  const wins = trades.filter((t) => t.pnl_points > 0);
  const losses = trades.filter((t) => t.pnl_points < 0);
  const grossProfit = wins.reduce((a, b) => a + b.pnl_points, 0);
  const grossLoss = losses.reduce((a, b) => a + Math.abs(b.pnl_points), 0);
  const netPts = grossProfit - grossLoss;
  const netMoney = trades.reduce((a, b) => a + (b.pnl_money || 0), 0);
  const winRate = trades.length ? (wins.length / trades.length) * 100 : 0;
  const avgWin = grossProfit / wins.length || 0;
  const avgLoss = grossLoss / losses.length || 0;
  const pf = grossLoss > 0 ? grossProfit / grossLoss : Infinity;
  const expectancy = trades.length ? netPts / trades.length : 0;

  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: Number(winRate.toFixed(2)),
    netPts: Number(netPts.toFixed(1)),
    netMoney: Number(netMoney.toFixed(2)),
    grossProfit: Number(grossProfit.toFixed(1)),
    grossLoss: Number(grossLoss.toFixed(1)),
    profitFactor: Number(isFinite(pf) ? pf.toFixed(2) : 0),
    avgWin: Number(avgWin.toFixed(1)),
    avgLoss: Number(avgLoss.toFixed(1)),
    expectancy: Number(expectancy.toFixed(2)),
    maxDrawdown: Number(maxDrawdown.toFixed(2)),
    finalEquity: Number(equity.toFixed(2)),
    returnPct: Number(((equity - p.balance) / p.balance) * 100).toFixed(2),
    tradeList: trades,
  };
};

/* ---------- parameter grid for optimization ---------- */
const baseParams = {
  fastEMA: 20,
  slowEMA: 50,
  rsiPeriod: 14,
  rsiOB: 70,
  rsiOS: 30,
  maxSpread: 220,
  stopLossPts: 300,
  takeProfitPts: 600,
  trailingStopPts: 150,
  trailingStepPts: 50,
  breakEvenPts: 200,
  breakEvenPlusPts: 20,
  riskPct: 1.0,
  fixedLot: 0.01,
  balance: 10000,
  digits: 3,
  point: 0.001,
  tickValue: 1.0,
  tickSize: 0.001,
  minLot: 0.01,
  maxLot: 100.0,
  lotStep: 0.01,
  stopsLevelPts: 0,
  sessionFilter: "none", // none|overlap|london|ny|no_asian
  dailyMaxLoss: 0,
  dailyProfitTarget: 0,
  maxTradesPerDay: 0,
  cooldownMin: 0,
};

const grid = {
  fastEMA: [15, 25],
  slowEMA: [45, 55],
  stopLossPts: [700, 1100, 1500],
  takeProfitPts: [1400, 2200, 3000],
  rsiOB: [70],
  rsiOS: [30],
  trailingStopPts: [400, 600],
  breakEvenPts: [500, 900],
  maxSpread: [220, 240],
  sessionFilter: ["none", "overlap"],
};

const cartesian = (obj) => {
  const keys = Object.keys(obj);
  const recurse = (idx, acc) => {
    if (idx === keys.length) return [acc];
    const key = keys[idx];
    const out = [];
    for (const v of obj[key]) {
      out.push(...recurse(idx + 1, { ...acc, [key]: v }));
    }
    return out;
  };
  return recurse(0, {});
};

const combinations = cartesian(grid);
console.log(`Grid size: ${combinations.length} combinations`);

/* ---------- run ---------- */
const results = [];

if (OPTIMIZE) {
  for (const combo of combinations) {
    const p = { ...baseParams, ...combo };
    const res = runBacktest(p, bars);
    results.push({ params: combo, ...res });
  }

  // rank by profit factor, then net pts
  results.sort((a, b) => {
    if (b.profitFactor !== a.profitFactor) return b.profitFactor - a.profitFactor;
    return b.netPts - a.netPts;
  });

  console.log("\n=== Top 10 Optimized Configs (ranked by profit factor) ===");
  for (const r of results.slice(0, 10)) {
    console.log(
      `PF=${r.profitFactor} | Net=${r.netPts}pts | WR=${r.winRate}% | Trades=${r.trades} | ` +
      `fast=${r.params.fastEMA} slow=${r.params.slowEMA} SL=${r.params.stopLossPts} ` +
      `TP=${r.params.takeProfitPts} RSI(${r.params.rsiOB}/${r.params.rsiOS}) ` +
      `Trail=${r.params.trailingStopPts} BE=${r.params.breakEvenPts} Spread<=${r.params.maxSpread} ` +
      `Session=${r.params.sessionFilter} | DD=${r.maxDrawdown} | Ret=${r.returnPct}%`
    );
  }

  const best = results[0];
  console.log("\n=== BEST CONFIG DETAILS ===");
  console.log(JSON.stringify(best.params, null, 2));
  console.log(`Net pts: ${best.netPts} | PF: ${best.profitFactor} | WR: ${best.winRate}% | Trades: ${best.trades}`);
  console.log(`Max DD: ${best.maxDrawdown} | Return: ${best.returnPct}%`);

  // write full results to CSV
  const outLines = [
    "rank,profitFactor,netPts,netMoney,winRate,trades,wins,losses,maxDrawdown,finalEquity,returnPct,expectancy,fastEMA,slowEMA,rsiPeriod,rsiOB,rsiOS,stopLossPts,takeProfitPts,trailingStopPts,trailingStepPts,breakEvenPts,breakEvenPlusPts,maxSpread,sessionFilter,riskPct,fixedLot",
  ];
  results.forEach((r, idx) => {
    const prm = r.params;
    outLines.push(
      `${idx + 1},${r.profitFactor},${r.netPts},${r.netMoney},${r.winRate},${r.trades},${r.wins},${r.losses},${r.maxDrawdown},${r.finalEquity},${r.returnPct},${r.expectancy},${prm.fastEMA},${prm.slowEMA},${prm.rsiPeriod},${prm.rsiOB},${prm.rsiOS},${prm.stopLossPts},${prm.takeProfitPts},${prm.trailingStopPts},${prm.trailingStepPts},${prm.breakEvenPts},${prm.breakEvenPlusPts},${prm.maxSpread},${prm.sessionFilter},${prm.riskPct},${prm.fixedLot}`
    );
  });
  fs.writeFileSync("optimization_results.csv", outLines.join("\n"));
  console.log("\nFull results written to optimization_results.csv");
} else {
  // single run with CLI overrides
  const p = {
    ...baseParams,
    fastEMA: parseInt(getArg("fast", baseParams.fastEMA), 10),
    slowEMA: parseInt(getArg("slow", baseParams.slowEMA), 10),
    rsiPeriod: parseInt(getArg("rsi", baseParams.rsiPeriod), 10),
    rsiOB: parseInt(getArg("rsi-ob", baseParams.rsiOB), 10),
    rsiOS: parseInt(getArg("rsi-os", baseParams.rsiOS), 10),
    maxSpread: parseInt(getArg("max-spread", baseParams.maxSpread), 10),
    stopLossPts: parseInt(getArg("sl", baseParams.stopLossPts), 10),
    takeProfitPts: parseInt(getArg("tp", baseParams.takeProfitPts), 10),
    trailingStopPts: parseInt(getArg("trail", baseParams.trailingStopPts), 10),
    trailingStepPts: parseInt(getArg("trail-step", baseParams.trailingStepPts), 10),
    breakEvenPts: parseInt(getArg("be", baseParams.breakEvenPts), 10),
    breakEvenPlusPts: parseInt(getArg("be-plus", baseParams.breakEvenPlusPts), 10),
    riskPct: parseFloat(getArg("risk-pct", baseParams.riskPct)),
    fixedLot: parseFloat(getArg("fixed-lot", baseParams.fixedLot)),
    balance: parseFloat(getArg("balance", baseParams.balance)),
    sessionFilter: getArg("session", baseParams.sessionFilter),
    dailyMaxLoss: parseFloat(getArg("daily-max-loss", baseParams.dailyMaxLoss)),
    dailyProfitTarget: parseFloat(getArg("daily-profit-target", baseParams.dailyProfitTarget)),
    maxTradesPerDay: parseInt(getArg("max-trades-day", baseParams.maxTradesPerDay), 10),
    cooldownMin: parseInt(getArg("cooldown", baseParams.cooldownMin), 10),
  };

  const res = runBacktest(p, bars);
  console.log("\n=== Single Backtest Result ===");
  console.log(`Trades: ${res.trades} | Wins: ${res.wins} | Losses: ${res.losses}`);
  console.log(`Win rate: ${res.winRate}% | Net: ${res.netPts} pts | Net money: $${res.netMoney}`);
  console.log(`Profit factor: ${res.profitFactor} | Avg win: ${res.avgWin} pts | Avg loss: ${res.avgLoss} pts`);
  console.log(`Expectancy: ${res.expectancy} pts/trade | Max DD: $${res.maxDrawdown} | Return: ${res.returnPct}%`);
  console.log(`Final equity: $${res.finalEquity}`);

  console.log("\n=== First 10 trades ===");
  for (const t of res.tradeList.slice(0, 10)) {
    console.log(
      `  ${t.entry_time.toISOString()} ${t.side.padEnd(5)} lot=${String(t.lot).padStart(5)} entry=${t.entry_price.toFixed(3)} SL=${t.sl.toFixed(3)} TP=${t.tp.toFixed(3)} -> ${t.exit_time.toISOString()} ${t.exit_price.toFixed(3)} ${t.exit_reason.padEnd(11)} pnl=${t.pnl_points.toFixed(1)}pts`
    );
  }
}
