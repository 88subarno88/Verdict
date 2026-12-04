import type { MarketView } from "./chain";

export const hbar = (tinybar: bigint, dp = 2) => (Number(tinybar) / 1e8).toFixed(dp);
export const usdc = (units: bigint, dp = 2) => (Number(units) / 1e6).toFixed(dp);
export const pct = (bps: number, dp = 1) => (bps / 100).toFixed(dp) + "%";
export const usdPrice = (oracleUnits: bigint | number) => "$" + (Number(oracleUnits) / 1e6).toFixed(5);

/** Amount of the market's input token (HBAR for a sell, USDC for a buy). */
export const amountIn = (m: Pick<MarketView, "sell">, v: bigint) => (m.sell ? `${hbar(v)} HBAR` : `${usdc(v)} USDC`);
export const amountOut = (m: Pick<MarketView, "sell">, v: bigint) => (m.sell ? `${usdc(v)} USDC` : `${hbar(v)} HBAR`);

export const duration = (sec: number) => {
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(sec % 3600 === 0 ? 0 : 1)} h`;
};

export function ago(unixSec: number, now = Date.now() / 1000) {
  const d = Math.max(0, now - unixSec);
  if (d < 60) return `${Math.floor(d)}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
}

export const clock = (unixSec: number) =>
  new Date(unixSec * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
