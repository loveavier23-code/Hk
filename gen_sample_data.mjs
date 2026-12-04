import fs from "fs";

// Simple deterministic PRNG (LCG)
let seed = 42;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};

const fmt = (d) => {
  const Y = d.getFullYear();
  const M = String(d.getMonth() + 1).padStart(2, "0");
  const D = String(d.getDate()).padStart(2, "0");
  const H = String(d.getHours()).padStart(2, "0");
  const Mn = String(d.getMinutes()).padStart(2, "0");
  return `${Y}.${M}.${D} ${H}:${Mn}`;
};

const start = new Date(2024, 0, 2, 0, 0);
let price = 2030;
const lines = ["datetime,open,high,low,close,tick_volume,spread"];

for (let i = 0; i < 2000; i++) {
  const t = new Date(start.getTime() + i * 5 * 60000);
  price += (rnd() - 0.5) * 0.6;
  const o = price;
  const h = o + Math.abs((rnd() - 0.5) * 0.8);
  const l = o - Math.abs((rnd() - 0.5) * 0.8);
  const c = o + (rnd() - 0.5) * 0.4;
  const hh = Math.max(h, o, c);
  const ll = Math.min(l, o, c);
  lines.push(
    `${fmt(t)},${o.toFixed(3)},${hh.toFixed(3)},${ll.toFixed(3)},${c.toFixed(3)},${Math.floor(50 + rnd() * 250)},${Math.floor(150 + rnd() * 91)}`
  );
}

fs.writeFileSync("xauusd_m5_sample.csv", lines.join("\n"));
console.log(`Wrote ${lines.length - 1} bars to xauusd_m5_sample.csv`);
