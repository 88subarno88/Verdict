/**
 * Historical HBAR/USDT 5-minute candles from Binance's public market-data API
 * (no key). Candle lows give the true minimum inside each horizon, which is
 * what the drawdown question needs. Cached in cache/sim/.
 */
import fs from "node:fs";
import path from "node:path";

export type Candle = { t: number; o: number; h: number; l: number; c: number }; // t = open time, unix s

const HOSTS = ["https://data-api.binance.vision", "https://api.binance.com"];
const CACHE = path.join(__dirname, "..", "..", "cache", "sim");

async function klines(startMs: number, limit = 1000): Promise<Candle[]> {
  let last: unknown;
  for (const host of HOSTS) {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch(`${host}/api/v3/klines?symbol=HBARUSDT&interval=5m&startTime=${startMs}&limit=${limit}`);
        if (!r.ok) throw new Error(`binance ${r.status}`);
        const rows = (await r.json()) as [number, string, string, string, string][];
        return rows.map((k) => ({ t: Math.floor(k[0] / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4] }));
      } catch (e) {
        last = e;
        await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
      }
    }
  }
  throw last;
}

/** The last `days` of 5-minute candles (cached per day count and end hour). */
export async function candles(days: number, endSec = Math.floor(Date.now() / 1000 / 3600) * 3600): Promise<Candle[]> {
  fs.mkdirSync(CACHE, { recursive: true });
  const file = path.join(CACHE, `hbarusdt-5m-${days}d-${endSec}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  const out: Candle[] = [];
  let start = (endSec - days * 86400) * 1000;
  while (start < endSec * 1000) {
    const batch = await klines(start);
    if (batch.length === 0) break;
    for (const k of batch) if (k.t < endSec) out.push(k);
    start = (batch.at(-1)!.t + 300) * 1000;
    await new Promise((res) => setTimeout(res, 250));
  }
  fs.writeFileSync(file, JSON.stringify(out));
  return out;
}
