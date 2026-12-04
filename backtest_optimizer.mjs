/**
 * XAUUSD Scalper EA - Enhanced backtester + grid-search optimizer (v2.1)
 * Matches XAUUSD_Scalper_Pro.mq5: multiple positions, reverse, RSI-extreme
 * entry mode, aggressive EMA, cooldown, ATR dynamic SL/TP, spread-adaptive.
 *
 * CSV columns: datetime,open,high,low,close,tick_volume,spread
 *   datetime: 'YYYY.MM.DD HH:MM'
 *
 * Usage:
 *   node backtest_optimizer.mjs --data xauusd_m5_1yr.csv [--optimize] [--limit N]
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
const LIMIT = getArg("limit", null);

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

const getHour = (d) => d.getUTCHours();
const isLondon = (h) => h >= 7 && h < 16;
const isNY = (h) => h >= 12 && h < 21;
const isOverlap = (h) => h >= 12 && h < 16;
const isAsian = (h) => h >= 0 && h < 7;

/* ---------- backtest core ---------- */
const runBacktest = (p, bars) => {
  const closes = bars.map((b) => b.close);
  const fastEMA = ema(closes, p.fastEMA);
  const slowEMA = ema(closes, p.slowEMA);
  const rsiVals = rsi(closes, p.rsiPeriod);
  const atrVals = ema(closes, p.atrPeriod).map(() => {
    // rough ATR proxy: average of recent high-low ranges; simplified here
    return null;
  });
  // ATR proxy = average true range over atrPeriod
  const atr = computeATR(bars, p.atrPeriod);
  const aggFast = ema(closes, p.aggFastEMA);
  const aggSlow = ema(closes, p.aggSlowEMA);

  const point = p.point;
  const digits = p.digits;

  // position state
  const openPositions = []; // array of position objects
  const trades = [];
  let lastBarTime = null;
  let lastDay = null;
  let dailyTrades = 0;
  let dailyPnl = 0;
  let equity = p.balance;
  let peakEquity = p.balance;
  let maxDrawdown = 0;
  let lastTradeBarTime = null;
  let lastTradeBarIdx = -1;

  const slValid = (side, sl, bid, ask) => {
    if (side === "BUY") {
      if (sl >= ask) return false;
      if (ask - sl < p.stopsLevel) return false;
    } else {
      if (sl <= bid) return false;
      if (sl - bid < p.stopsLevel) return false;
    }
    return true;
  };

  const resetDaily = (bar) => {
    const day = bar.time.getUTCFullYear() * 10000 +
                (bar.time.getUTCMonth() + 1) * 100 + bar.time.getUTCDate();
    if (lastDay !== day) {
      lastDay = day;
      dailyTrades = 0;
      dailyPnl = 0;
    }
  };

  const closePosition = (pos, exitPx, reason, bar) => {
    pos.exit_time = bar.time;
    pos.exit_price = exitPx;
    const pts =
      pos.side === "BUY"
        ? (exitPx - pos.entry_price) / point
        : (pos.entry_price - exitPx) / point;
    pos.pnl_points = pts;
    pos.pnl_money = pts * point * p.tickValue * pos.lot;
    pos.exit_reason = reason;
    trades.push(pos);
    equity += pos.pnl_money;
    dailyPnl += pos.pnl_money;
    dailyTrades++;
    peakEquity = Math.max(peakEquity, equity);
    maxDrawdown = Math.max(maxDrawdown, peakEquity - equity);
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

  const managePosition = (pos, bar, i) => {
    const openPrice = pos.entry_price;
    let sl = pos.sl;
    const tp = pos.tp;
    const bid = bar.close;
    const ask = bar.close;
    let newSl = sl;

    // breakeven
    if (p.breakEvenPts > 0) {
      if (pos.side === "BUY") {
        if (bid - openPrice >= p.beTrig) newSl = normPrice(openPrice + p.bePlus, digits);
      } else {
        if (openPrice - ask >= p.beTrig) newSl = normPrice(openPrice - p.bePlus, digits);
      }
      if (newSl !== sl && slValid(pos.side, newSl, bid, ask)) {
        pos.sl = newSl;
        sl = newSl;
        return pos;
      }
    }

    // trailing
    if (p.trailDist > 0) {
      if (pos.side === "BUY") {
        if (bid - openPrice > p.trailDist) {
          newSl = normPrice(bid - p.trailDist, digits);
          if (sl === 0 || newSl > sl + p.trailStep) pos.sl = newSl;
        }
      } else {
        if (openPrice - ask > p.trailDist) {
          newSl = normPrice(ask + p.trailDist, digits);
          if (sl === 0 || newSl < sl - p.trailStep) pos.sl = newSl;
        }
      }
    }

    // time exit
    if (p.timeExitBars > 0) {
      const barsElapsed = i - pos.entryBarIdx;
      if (barsElapsed >= p.timeExitBars) {
        const exitPx = pos.side === "BUY" ? bar.close : bar.close;
        closePosition(pos, exitPx, "TIME", bar);
        return null;
      }
    }

    const hit = checkExit(pos, bar);
    if (hit) {
      const [exitPx, reason] = hit;
      closePosition(pos, exitPx, reason, bar);
      return null;
    }
    return pos;
  };

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (fastEMA[i] == null || slowEMA[i] == null || rsiVals[i] == null || atr[i] == null) continue;

    resetDaily(bar);

    const sameBar = lastBarTime !== null && bar.time.getTime() === lastBarTime.getTime();

    // spread filter
    if (bar.spread > p.maxSpread) {
      // still manage open positions
      const next = [];
      for (const pos of openPositions) {
        const m = managePosition(pos, bar, i);
        if (m) next.push(m);
      }
      openPositions.length = 0;
      openPositions.push(...next);
      continue;
    }

    lastBarTime = bar.time;

    // manage all open positions
    const next = [];
    for (const pos of openPositions) {
      const m = managePosition(pos, bar, i);
      if (m) next.push(m);
    }
    openPositions.length = 0;
    openPositions.push(...next);

    // daily breakers
    if (p.dailyMaxLoss > 0 && dailyPnl <= -p.dailyMaxLoss) continue;
    if (p.dailyProfitTarget > 0 && dailyPnl >= p.dailyProfitTarget) continue;
    if (p.maxTradesPerDay > 0 && dailyTrades >= p.maxTradesPerDay) continue;

    // session filter
    const h = getHour(bar.time);
    if (p.sessionFilter === "overlap" && !isOverlap(h)) continue;
    if (p.sessionFilter === "london" && !isLondon(h)) continue;
    if (p.sessionFilter === "ny" && !isNY(h)) continue;
    if (p.sessionFilter === "no_asian" && isAsian(h)) continue;

    // max positions
    if (p.maxPositions > 0 && openPositions.length >= p.maxPositions) continue;

    // cooldown
    if (p.cooldownBars > 0 && lastTradeBarTime !== null) {
      const barsSince = i - lastTradeBarIdx;
      if (barsSince < p.cooldownBars) continue;
    }

    if (i === 0) continue;

    // --- signals ---
    const fPrev = fastEMA[i - 1];
    const fCur = fastEMA[i];
    const sPrev = slowEMA[i - 1];
    const sCur = slowEMA[i];
    const rCur = rsiVals[i];
    const afCur = aggFast[i];
    const asCur = aggSlow[i];

    const crossBuy = fPrev <= sPrev && fCur > sCur;
    const crossSell = fPrev >= sPrev && fCur < sCur;

    const rsiBuy = rCur < p.rsiOS && afCur > asCur;
    const rsiSell = rCur > p.rsiOB && afCur < asCur;

    let buyOk = false;
    let sellOk = false;

    if (p.entryMode === 0 || p.entryMode === 2) {
      if (crossBuy && rCur < p.rsiOB) buyOk = true;
      if (crossSell && rCur > p.rsiOS) sellOk = true;
    }
    if (p.entryMode === 1 || p.entryMode === 2) {
      if (rsiBuy) buyOk = true;
      if (rsiSell) sellOk = true;
    }

    if (!buyOk && !sellOk) continue;

    // lot size
    let lot;
    if (p.riskPct > 0 && p.stopLossPts > 0) {
      const riskMoney = (p.balance * p.riskPct) / 100;
      const riskPerLot = (p.stopLossPts * point * p.tickValue) / p.tickSize;
      lot = riskPerLot > 0 ? riskMoney / riskPerLot : p.fixedLot;
    } else {
      lot = p.fixedLot;
    }
    lot = normLot(lot, p.minLot, p.maxLot, p.lotStep);

    const bid = bar.close;
    const ask = bar.close;

    const slDist = p.useATR && atr[i] > 0
      ? atr[i] * p.atrSLMul
      : p.stopLossPts * point;
    const tpDist = p.useATR && atr[i] > 0
      ? atr[i] * p.atrTPMul
      : p.takeProfitPts * point;

    // spread-adaptive
    const spreadPts = bar.spread * point;
    const spreadRatio = atr[i] > 0 ? spreadPts / atr[i] : 1.0;
    let sDist = slDist, tDist = tpDist;
    if (spreadRatio > 0.5) { sDist *= 1.5; tDist *= 1.5; }

    // reverse: close opposite positions
    if (p.allowReverse) {
      if (buyOk) {
        for (let j = openPositions.length - 1; j >= 0; j--) {
          if (openPositions[j].side === "SELL") {
            closePosition(openPositions[j], bar.close, "REVERSE", bar);
            openPositions.splice(j, 1);
          }
        }
      }
      if (sellOk) {
        for (let j = openPositions.length - 1; j >= 0; j--) {
          if (openPositions[j].side === "BUY") {
            closePosition(openPositions[j], bar.close, "REVERSE", bar);
            openPositions.splice(j, 1);
          }
        }
      }
    }

    if (buyOk) {
      const sl = normPrice(ask - sDist, digits);
      const tp = normPrice(ask + tDist, digits);
      if (sl >= ask || ask - sl < p.stopsLevel) continue;
      openPositions.push({
        side: "BUY", entry_time: bar.time, entry_price: ask, lot, sl, tp,
        entryBarIdx: i,
      });
    }
    if (sellOk) {
      const sl = normPrice(bid + sDist, digits);
      const tp = normPrice(bid - tDist, digits);
      if (sl <= bid || sl - bid < p.stopsLevel) continue;
      openPositions.push({
        side: "SELL", entry_time: bar.time, entry_price: bid, lot, sl, tp,
        entryBarIdx: i,
      });
    }

    lastTradeBarTime = bar.time;
    lastTradeBarIdx = i;
  }

  // close remaining at last bar
  const last = bars[bars.length - 1];
  for (const pos of openPositions) {
    closePosition(pos, last.close, "END_OF_DATA", last);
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

/* ---------- ATR computation (true range average) ---------- */
const computeATR = (bars, period) => {
  const out = new Array(bars.length).fill(null);
  if (period <= 0 || bars.length < period + 1) return out;
  const tr = [];
  for (let i = 1; i < bars.length; i++) {
    const hl = bars[i].high - bars[i].low;
    const hc = Math.abs(bars[i].high - bars[i - 1].close);
    const lc = Math.abs(bars[i].low - bars[i - 1].close);
    tr[i] = Math.max(hl, hc, lc);
  }
  // Wilder smoothing
  let atr = 0;
  for (let i = 1; i <= period; i++) atr += tr[i];
  atr /= period;
  out[period] = atr;
  for (let i = period + 1; i < bars.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    out[i] = atr;
  }
  return out;
};

/* ---------- parameter grid ---------- */
const baseParams = {
  fastEMA: 15,
  slowEMA: 45,
  rsiPeriod: 14,
  rsiOB: 70,
  rsiOS: 30,
  aggFastEMA: 5,
  aggSlowEMA: 12,
  atrPeriod: 14,
  atrSLMul: 1.5,
  atrTPMul: 3.0,
  maxSpread: 240,
  stopLossPts: 800,
  takeProfitPts: 1600,
  trailingStopPts: 400,
  trailingStepPts: 100,
  breakEvenPts: 600,
  breakEvenPlusPts: 50,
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
  entryMode: 2,           // 0=cross,1=rsi_extreme,2=both
  maxPositions: 3,
  allowReverse: true,
  cooldownBars: 0,
  sessionFilter: "none",
  dailyMaxLoss: 0,
  dailyProfitTarget: 0,
  maxTradesPerDay: 20,
  useATR: true,
  timeExitBars: 0,
};

const grid = {
  entryMode: [2],
  fastEMA: [15],
  slowEMA: [45],
  aggFastEMA: [5],
  aggSlowEMA: [12],
  stopLossPts: [700, 1000, 1400],
  takeProfitPts: [1400, 2000, 2800],
  rsiOB: [70],
  rsiOS: [30],
  trailingStopPts: [400, 600],
  breakEvenPts: [600],
  maxSpread: [220, 240],
  maxPositions: [1, 3, 5],
  allowReverse: [true],
  cooldownBars: [0],
  sessionFilter: ["none"],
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
    p.beTrig = p.breakEvenPts * p.point;
    p.bePlus = p.breakEvenPlusPts * p.point;
    p.trailDist = p.trailingStopPts * p.point;
    p.trailStep = p.trailingStepPts * p.point;
    const res = runBacktest(p, bars);
    results.push({ params: combo, ...res });
  }

  results.sort((a, b) => {
    if (b.profitFactor !== a.profitFactor) return b.profitFactor - a.profitFactor;
    return b.netPts - a.netPts;
  });

  console.log("\n=== Top 10 Optimized Configs (ranked by profit factor) ===");
  for (const r of results.slice(0, 10)) {
    console.log(
      `PF=${r.profitFactor} | Net=${r.netPts}pts | WR=${r.winRate}% | Trades=${r.trades} | ` +
      `mode=${r.params.entryMode} fast=${r.params.fastEMA} slow=${r.params.slowEMA} ` +
      `SL=${r.params.stopLossPts} TP=${r.params.takeProfitPts} ` +
      `maxPos=${r.params.maxPositions} Spread<=${r.params.maxSpread} ` +
      `DD=${r.maxDrawdown} | Ret=${r.returnPct}%`
    );
  }

  const best = results[0];
  console.log("\n=== BEST CONFIG ===");
  console.log(JSON.stringify(best.params, null, 2));
  console.log(`Net pts: ${best.netPts} | PF: ${best.profitFactor} | WR: ${best.winRate}% | Trades: ${best.trades}`);
  console.log(`Max DD: ${best.maxDrawdown} | Return: ${best.returnPct}%`);

  const outLines = [
    "rank,profitFactor,netPts,netMoney,winRate,trades,wins,losses,maxDrawdown,finalEquity,returnPct,expectancy,entryMode,fastEMA,slowEMA,aggFastEMA,aggSlowEMA,rsiOB,rsiOS,stopLossPts,takeProfitPts,trailingStopPts,breakEvenPts,maxSpread,maxPositions,allowReverse,cooldownBars,sessionFilter,riskPct,fixedLot",
  ];
  results.forEach((r, idx) => {
    const prm = r.params;
    outLines.push(
      `${idx + 1},${r.profitFactor},${r.netPts},${r.netMoney},${r.winRate},${r.trades},${r.wins},${r.losses},${r.maxDrawdown},${r.finalEquity},${r.returnPct},${r.expectancy},${prm.entryMode},${prm.fastEMA},${prm.slowEMA},${prm.aggFastEMA},${prm.aggSlowEMA},${prm.rsiOB},${prm.rsiOS},${prm.stopLossPts},${prm.takeProfitPts},${prm.trailingStopPts},${prm.breakEvenPts},${prm.maxSpread},${prm.maxPositions},${prm.allowReverse},${prm.cooldownBars},${prm.sessionFilter},${prm.riskPct},${prm.fixedLot}`
    );
  });
  fs.writeFileSync("optimization_results.csv", outLines.join("\n"));
  console.log("\nFull results written to optimization_results.csv");
} else {
  const p = {
    ...baseParams,
    fastEMA: parseInt(getArg("fast", baseParams.fastEMA), 10),
    slowEMA: parseInt(getArg("slow", baseParams.slowEMA), 10),
    entryMode: parseInt(getArg("entry-mode", baseParams.entryMode), 10),
    aggFastEMA: parseInt(getArg("agg-fast", baseParams.aggFastEMA), 10),
    aggSlowEMA: parseInt(getArg("agg-slow", baseParams.aggSlowEMA), 10),
    stopLossPts: parseInt(getArg("sl", baseParams.stopLossPts), 10),
    takeProfitPts: parseInt(getArg("tp", baseParams.takeProfitPts), 10),
    maxPositions: parseInt(getArg("max-pos", baseParams.maxPositions), 10),
    maxSpread: parseInt(getArg("max-spread", baseParams.maxSpread), 10),
    trailingStopPts: parseInt(getArg("trail", baseParams.trailingStopPts), 10),
    breakEvenPts: parseInt(getArg("be", baseParams.breakEvenPts), 10),
    rsiOB: parseInt(getArg("rsi-ob", baseParams.rsiOB), 10),
    rsiOS: parseInt(getArg("rsi-os", baseParams.rsiOS), 10),
    sessionFilter: getArg("session", baseParams.sessionFilter),
    cooldownBars: parseInt(getArg("cooldown", baseParams.cooldownBars), 10),
    allowReverse: !hasArg("no-reverse"),
    useATR: !hasArg("no-atr"),
    riskPct: parseFloat(getArg("risk-pct", baseParams.riskPct)),
    fixedLot: parseFloat(getArg("fixed-lot", baseParams.fixedLot)),
  };
  p.beTrig = p.breakEvenPts * p.point;
  p.bePlus = p.breakEvenPlusPts * p.point;
  p.trailDist = p.trailingStopPts * p.point;
  p.trailStep = p.trailingStepPts * p.point;

  const res = runBacktest(p, bars);
  console.log("\n=== Single Backtest Result ===");
  console.log(`Trades: ${res.trades} | Wins: ${res.wins} | Losses: ${res.losses}`);
  console.log(`Win rate: ${res.winRate}% | Net: ${res.netPts} pts | Net money: $${res.netMoney}`);
  console.log(`Profit factor: ${res.profitFactor} | Avg win: ${res.avgWin} pts | Avg loss: ${res.avgLoss} pts`);
  console.log(`Expectancy: ${res.expectancy} pts/trade | Max DD: $${res.maxDrawdown} | Return: ${res.returnPct}%`);
  console.log(`Final equity: $${res.finalEquity}`);

  console.log("\n=== First 15 trades ===");
  for (const t of res.tradeList.slice(0, 15)) {
    console.log(
      `  ${t.entry_time.toISOString()} ${t.side.padEnd(5)} lot=${String(t.lot).padStart(5)} entry=${t.entry_price.toFixed(3)} SL=${t.sl.toFixed(3)} TP=${t.tp.toFixed(3)} -> ${t.exit_time.toISOString()} ${t.exit_price.toFixed(3)} ${t.exit_reason.padEnd(11)} pnl=${t.pnl_points.toFixed(1)}pts`
    );
  }
}
