/**
 * Facts that every forecaster sees for one market, computed once so the Quant
 * and the Claude forecasters reason from the same numbers.
 */
import type { PricePoint } from "./price";
import { afterTrade, exposureOf, ewmaSigma, type Portfolio } from "./forecasters/quant";

const YEAR = 365 * 24 * 3600;
const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
const pct = (x: number) => r2(x * 100);

/** Price at or just before time t (history is ascending). */
function priceAt(hist: PricePoint[], t: number): number {
  let p = hist[0]?.p ?? 0;
  for (const h of hist) {
    if (h.t > t) break;
    p = h.p;
  }
  return p;
}

export type PriceFacts = {
  hbarUsd: number;
  changePct: { "1h": number; "6h": number; "24h": number };
  high24h: number;
  low24h: number;
  /** EWMA (6h half-life) volatility, annualised, % */
  volAnnualPct: number;
  /** last 12 hourly prices, oldest first */
  hourly: number[];
};

export function priceFacts(hist: PricePoint[], spot: number): PriceFacts {
  const t = hist.at(-1)?.t ?? Math.floor(Date.now() / 1000);
  const ch = (sec: number) => {
    const p0 = priceAt(hist, t - sec);
    return p0 > 0 ? pct(spot / p0 - 1) : 0;
  };
  const ps = hist.map((h) => h.p);
  const hourly: number[] = [];
  for (let k = 11; k >= 0; k--) hourly.push(r4(priceAt(hist, t - k * 3600)));
  return {
    hbarUsd: r4(spot),
    changePct: { "1h": ch(3600), "6h": ch(6 * 3600), "24h": ch(24 * 3600) },
    high24h: r4(Math.max(...ps, spot)),
    low24h: r4(Math.min(...ps, spot)),
    volAnnualPct: pct(ewmaSigma(hist) * Math.sqrt(YEAR)),
    hourly,
  };
}

export type ProposalFacts = {
  question: string;
  proposal: { side: "sell" | "buy"; maxAmountIn: number; unit: string; quotedOut: number; reason: string; reasonVerified: boolean };
  vaultBefore: Portfolio & { hbarExposurePct: number };
  vaultAfter: Portfolio & { hbarExposurePct: number };
  policy: { maxDrawdownPct: number; horizonHours: number; thresholdPct: number };
  /** HBAR fall (%) from the execution price that would break the budget; null = cannot break */
  breakingFallPct: number | null;
  /** that fall in units of the horizon's 1-sigma move (from the EWMA vol) */
  breakingFallSigmas: number | null;
  price: PriceFacts;
  note: string;
};

export function proposalFacts(x: {
  vault: Portfolio;
  hbarToStable: boolean;
  amountIn: number;
  quotedOut: number;
  reason: string;
  reasonVerified: boolean;
  priceUsd: number;
  history: PricePoint[];
  maxDrawdown: number;
  horizonSec: number;
  threshold: number;
}): ProposalFacts {
  const post = afterTrade(x.vault, x.hbarToStable, x.amountIn, x.quotedOut);
  const eBefore = exposureOf(x.vault, x.priceUsd);
  const eAfter = exposureOf(post, x.priceUsd);
  const fall = eAfter > x.maxDrawdown ? x.maxDrawdown / eAfter : null;
  const sigmaH = ewmaSigma(x.history) * Math.sqrt(x.horizonSec);
  return {
    question:
      `If this trade executes, does the vault lose less than ${pct(x.maxDrawdown)}% of its value ` +
      `(post-trade holdings, HBAR at its lowest price vs the execution price) within ${r2(x.horizonSec / 3600)} h?`,
    proposal: {
      side: x.hbarToStable ? "sell" : "buy",
      maxAmountIn: r4(x.amountIn),
      unit: x.hbarToStable ? "HBAR" : "USDC",
      quotedOut: r4(x.quotedOut),
      reason: x.reason,
      reasonVerified: x.reasonVerified,
    },
    vaultBefore: { hbar: r2(x.vault.hbar), stable: r2(x.vault.stable), hbarExposurePct: pct(eBefore) },
    vaultAfter: { hbar: r2(post.hbar), stable: r2(post.stable), hbarExposurePct: pct(eAfter) },
    policy: { maxDrawdownPct: pct(x.maxDrawdown), horizonHours: r2(x.horizonSec / 3600), thresholdPct: pct(x.threshold) },
    breakingFallPct: fall === null ? null : pct(fall),
    breakingFallSigmas: fall === null || sigmaH <= 0 ? null : r2(-Math.log(1 - fall) / sigmaH),
    price: priceFacts(x.history, x.priceUsd),
    note:
      "USDC counts as stable at $1. The testnet swap pool is off-market, so holdings are valued at the real HBAR/USD price. " +
      "The trade is evaluated at its maximum size; the market may only shrink it.",
  };
}
