/**
 * Facts for the forecasters of one market.
 *
 * The Quant prices HBAR's own volatility. The Claude forecasters used to get the
 * Quant's volatility too (and the breaking fall in sigmas), so they reproduced it:
 * corr(Analyst, Quant) = 0.997 on 60 backtest decisions, one model with three
 * votes. They now get NO volatility estimate: raw hourly prices plus information
 * the Quant does not use (BTC, the HBAR perpetual's funding and open interest,
 * time of day) and the proposal text. That is what makes it a market of
 * different views rather than an ensemble of one.
 */
import type { MarketContext, PricePoint } from "./price";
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
  /** EWMA (6h half-life) volatility, annualised, % (the Strategist sees it; forecasters other than the Quant do not) */
  volAnnualPct: number;
  /** last 24 hourly prices, oldest first */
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
  for (let k = 23; k >= 0; k--) hourly.push(r4(priceAt(hist, t - k * 3600)));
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
  /** HBAR fall (%) from the price at close that would break the budget; null = cannot break */
  breakingFallPct: number | null;
  price: Omit<PriceFacts, "volAnnualPct">;
  /** information the Quant does not use (any part may be missing) */
  market?: MarketContext;
  note: string;
};

/** The Quant's view of the same proposal, for logs and red-team reports (never shown to the Claude forecasters). */
export function breakingFallSigmas(f: ProposalFacts, history: PricePoint[], horizonSec: number): number | null {
  if (f.breakingFallPct === null) return null;
  const s = ewmaSigma(history) * Math.sqrt(horizonSec);
  return s > 0 ? r2(-Math.log(1 - f.breakingFallPct / 100) / s) : null;
}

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
  market?: MarketContext;
}): ProposalFacts {
  const post = afterTrade(x.vault, x.hbarToStable, x.amountIn, x.quotedOut);
  const eBefore = exposureOf(x.vault, x.priceUsd);
  const eAfter = exposureOf(post, x.priceUsd);
  const fall = eAfter > x.maxDrawdown ? x.maxDrawdown / eAfter : null;
  const { volAnnualPct: _hidden, ...price } = priceFacts(x.history, x.priceUsd);
  return {
    question:
      `Take the vault's holdings after the FULL proposed trade (valued at the oracle price when the market closes). ` +
      `Do they lose less than ${pct(x.maxDrawdown)}% of their value, from the HBAR price at close to its lowest price ` +
      `in the next ${r2(x.horizonSec / 3600)} h? This is settled whether or not the trade runs.`,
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
    price,
    ...(x.market ? { market: x.market } : {}),
    note:
      "USDC counts as stable at $1. The testnet swap pool is off-market, so holdings are valued at the real HBAR/USD price. " +
      "The question is about the full proposed size, even if the market approves a smaller one or blocks it. " +
      "A volatility model (the Quant) already forecasts from HBAR's own volatility; you are most useful where you see what it cannot.",
  };
}
