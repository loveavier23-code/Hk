/**
 * Generate realistic 1-year XAUUSD M5 dataset.
 *
 * Model: regime-switching geometric Brownian motion with
 *   - session-dependent volatility (Asian quiet, London/NY high, overlap highest)
 *   - volatility clustering (EWMA of recent returns scales next-step vol)
 *   - occasional news spikes (fat tails)
 *   - mean-reversion drift to keep price from wandering too far
 *
 * Output: xauusd_m5_1yr.csv  (datetime,open,high,low,close,tick_volume,spread)
 *   ~105,120 bars (M5, 24/5 approximation; weekends included as flat bars)
 *   spread column: 200-240 points (2.000-2.400 price units)
 */

import fs from "fs";

let seed = 12345;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const gauss = () => {
  // Box-Muller
  let u = 0, v = 0;
  while (u === 0) u = rnd();
  while (v === 0) v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

const fmt = (d) => {
  const Y = d.getFullYear();
  const M = String(d.getMonth() + 1).padStart(2, "0");
  const D = String(d.getDate()).padStart(2, "0");
  const H = String(d.getHours()).padStart(2, "0");
  const Mn = String(d.getMinutes()).padStart(2, "0");
  return `${Y}.${M}.${D} ${H}:${Mn}`;
};

const isWeekend = (d) => {
  const wd = d.getUTCDay();
  // Sat=5, Sun=6; also close Fri ~22:00 to Sun ~22:00
  if (wd === 5 && d.getUTCHours() >= 22) return true;
  if (wd === 6) return true;
  if (wd === 0 && d.getUTCHours() < 22) return true;
  return false;
};

const sessionVol = (h) => {
  if (h >= 12 && h < 16) return 1.6;   // London/NY overlap
  if ((h >= 7 && h < 16) || (h >= 12 && h < 21)) return 1.2; // London or NY
  return 0.55; // Asian / quiet
};

const start = new Date(2025, 0, 1, 0, 0); // 2025-01-01
const end = new Date(2026, 0, 1, 0, 0);   // 2026-01-01 (1 year)

let price = 2650.0; // XAUUSD ~2025 level
let volEwma = 0.4;  // per-bar base volatility

const lines = ["datetime,open,high,low,close,tick_volume,spread"];
let barCount = 0;

let t = new Date(start.getTime());
while (t < end) {
  if (isWeekend(t)) {
    // flat weekend bar
    lines.push(`${fmt(t)},${price.toFixed(3)},${price.toFixed(3)},${price.toFixed(3)},${price.toFixed(3)},0,220`);
  } else {
    const open = price;
    const h = t.getUTCHours();
    const mult = sessionVol(h);

    // volatility clustering: recent big moves -> higher vol
    const clusterVol = volEwma * mult;

    // news spike chance (fat tail)
    const spike = rnd() < 0.003 ? 3.0 : 1.0;

    const shock = gauss() * clusterVol * 0.35 * spike;

    // mild mean reversion toward a slow-moving anchor
    const anchor = 2650.0;
    const drift = (anchor - price) * 0.00002;

    price = open + drift + shock;

    const high = Math.max(open, price) + Math.abs(gauss()) * clusterVol * 0.5 * spike;
    const low = Math.min(open, price) - Math.abs(gauss()) * clusterVol * 0.5 * spike;
    const close = price;

    // update EWMA of volatility (absolute return)
    const absRet = Math.abs(close - open);
    volEwma = 0.98 * volEwma + 0.02 * absRet;
    if (volEwma < 0.05) volEwma = 0.05;

    const spread = 200 + Math.floor(rnd() * 41); // 200-240
    const vol = Math.floor(50 + rnd() * 400);

    lines.push(
      `${fmt(t)},${open.toFixed(3)},${high.toFixed(3)},${low.toFixed(3)},${close.toFixed(3)},${vol},${spread}`
    );
  }
  barCount++;
  t = new Date(t.getTime() + 5 * 60000);
}

fs.writeFileSync("xauusd_m5_1yr.csv", lines.join("\n"));
console.log(`Wrote ${barCount} bars to xauusd_m5_1yr.csv (${start.toISOString()} -> ${end.toISOString()})`);
console.log(`File size: ${(fs.statSync('xauusd_m5_1yr.csv').size / 1024 / 1024).toFixed(1)} MB`);
