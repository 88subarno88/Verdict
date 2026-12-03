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

/** Oracle units: USDC (6 dp) per whole HBAR. */
export const toOraclePrice = (usd: number) => BigInt(Math.round(usd * 1e6));
export const fromOraclePrice = (units: bigint) => Number(units) / 1e6;
