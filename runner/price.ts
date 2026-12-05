/**
 * Live HBAR/USD price and recent history from CoinGecko's free API (no key).
 *
 * Why not Pyth: Pyth's contract is on Hedera testnet, but its on-chain HBAR price
 * is ~100 days stale and the Hermes update service now returns 401 without an API
 * key (checked 2026-12-04). The keeper therefore acts as a disclosed, trusted
 * reporter: it publishes every sample to HCS first and cites the sequence number
 * on-chain, so anyone can audit what was reported.
 */
const CG = process.env.COINGECKO_URL || "https://api.coingecko.com/api/v3";
const COIN = "hedera-hashgraph";

export type PricePoint = { t: number; p: number }; // unix seconds, USD per HBAR

async function getJson(url: string, tries = 3): Promise<any> {
  for (let i = 0; ; i++) {
    let r: Response;
    try {
      r = await fetch(url, { headers: { accept: "application/json" } });
    } catch (e) {
      // network blip (DNS, TLS): retry like a 5xx
      if (i + 1 >= tries) throw e;
      await new Promise((res) => setTimeout(res, 5_000 * (i + 1)));
      continue;
    }
    if (r.ok) return r.json();
    if (i + 1 >= tries || (r.status !== 429 && r.status < 500)) throw new Error(`price API ${r.status} for ${url}`);
    await new Promise((res) => setTimeout(res, 5_000 * (i + 1)));
  }
}

/** Latest HBAR/USD. */
export async function spotUsd(): Promise<PricePoint> {
  const d = await getJson(`${CG}/simple/price?ids=${COIN}&vs_currencies=usd&include_last_updated_at=true`);
  const row = d[COIN];
  if (!row?.usd) throw new Error("price API: no HBAR price");
  return { t: row.last_updated_at ?? Math.floor(Date.now() / 1000), p: row.usd };
}

/** ~5-minute HBAR/USD points for the last `days` (CoinGecko gives 5-min data for 1 day, hourly for 2-90). */
export async function history(days = 1): Promise<PricePoint[]> {
  const d = await getJson(`${CG}/coins/${COIN}/market_chart?vs_currency=usd&days=${days}`);
  return (d.prices as [number, number][]).map(([ms, p]) => ({ t: Math.floor(ms / 1000), p }));
}

/**
 * HBAR/USD points between two unix times. CoinGecko returns 5-minute points for
 * ranges up to a day (hourly beyond), which is how the keeper fills gaps in its
 * own HCS samples (e.g. if the runner was offline during part of a horizon).
 */
export async function historyRange(fromSec: number, toSec: number): Promise<PricePoint[]> {
  const d = await getJson(`${CG}/coins/${COIN}/market_chart/range?vs_currency=usd&from=${fromSec}&to=${toSec}`);
  return (d.prices as [number, number][])
    .map(([ms, p]) => ({ t: Math.floor(ms / 1000), p }))
    .filter((x) => x.t >= fromSec && x.t <= toSec);
}

/** Intervals of [start, end] longer than maxGap seconds that contain no sample. */
export function coverageGaps(start: number, end: number, times: number[], maxGap: number): [number, number][] {
  const ts = [start, ...times.filter((t) => t > start && t < end).sort((a, b) => a - b), end];
  const out: [number, number][] = [];
  for (let i = 1; i < ts.length; i++) if (ts[i] - ts[i - 1] > maxGap) out.push([Math.floor(ts[i - 1]), Math.ceil(ts[i])]);
  return out;
}

/** Oracle units: USDC (6 dp) per whole HBAR. */
export const toOraclePrice = (usd: number) => BigInt(Math.round(usd * 1e6));
export const fromOraclePrice = (units: bigint) => Number(units) / 1e6;

/**
 * Information the Quant does NOT use, for the Claude forecasters: BTC's recent
 * moves (HBAR follows BTC with a short lag), the HBAR perpetual's funding rate and
 * open-interest change on Binance (crowded longs unwind into sharp falls), and the
 * time of day (US session hours carry more of the big moves). Every part is
 * optional: a source that fails is left out rather than failing the forecast.
 */
export type MarketContext = {
  btcChangePct?: { "1h": number; "6h": number; "24h": number };
  hbarPerp?: { fundingRatePct: number; openInterestChange24hPct: number | null; markVsIndexPct: number };
  utc: string; // e.g. "Fri 14:20 UTC"
};

const BINANCE_F = process.env.BINANCE_FAPI_URL || "https://fapi.binance.com";
const r2 = (x: number) => Math.round(x * 100) / 100;

export async function marketContext(nowSec = Math.floor(Date.now() / 1000)): Promise<MarketContext> {
  const d = new Date(nowSec * 1000);
  const out: MarketContext = {
    utc: `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`,
  };
  try {
    const j = await getJson(`${CG}/coins/bitcoin/market_chart?vs_currency=usd&days=1`, 2);
    const pts = (j.prices as [number, number][]).map(([ms, p]) => ({ t: ms / 1000, p }));
    const last = pts.at(-1)!;
    const at = (sec: number) => [...pts].reverse().find((x) => x.t <= last.t - sec)?.p ?? pts[0].p;
    const ch = (sec: number) => r2((last.p / at(sec) - 1) * 100);
    out.btcChangePct = { "1h": ch(3600), "6h": ch(6 * 3600), "24h": ch(24 * 3600 - 300) };
  } catch {
    // leave it out
  }
  try {
    const prem = await getJson(`${BINANCE_F}/fapi/v1/premiumIndex?symbol=HBARUSDT`, 2);
    let oiChange: number | null = null;
    try {
      const oi = (await getJson(`${BINANCE_F}/futures/data/openInterestHist?symbol=HBARUSDT&period=1h&limit=25`, 2)) as {
        sumOpenInterest: string;
      }[];
      if (oi.length >= 2) oiChange = r2((Number(oi.at(-1)!.sumOpenInterest) / Number(oi[0].sumOpenInterest) - 1) * 100);
    } catch {
      // leave it out
    }
    out.hbarPerp = {
      fundingRatePct: Math.round(Number(prem.lastFundingRate) * 1e6) / 1e4,
      openInterestChange24hPct: oiChange,
      markVsIndexPct: Math.round((Number(prem.markPrice) / Number(prem.indexPrice) - 1) * 1e6) / 1e4,
    };
  } catch {
    // leave it out
  }
  return out;
}
