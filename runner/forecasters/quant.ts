/**
 * Quant forecaster: no LLM, pure maths, deterministic.
 *
 * Question: "If this trade executes, does the vault stay within a max drawdown X
 * over horizon H?" The vault holds HBAR and USDC, so after the trade its value is
 * V(t) = h * S(t) + u, and the loss at the lowest price is e * (1 - Smin/S0),
 * where e = h*S0 / V0 is the HBAR exposure. The budget breaks iff
 *
 *     Smin / S0 < B = 1 - X / e.
 *
 * With S a driftless geometric Brownian motion and volatility sigma (per sqrt
 * second), the reflection principle gives
 *
 *     P(min over H below B*S0) = 2 * Phi( ln(B) / (sigma * sqrt(H)) ),
 *
 * and the forecast is p = 1 - P(breach). sigma is an EWMA of recent squared
 * log returns, which tracks volatility clustering (calm follows calm).
 *
 * The outcome is read from discrete price samples (the keeper's HCS samples,
 * every SAMPLE_SECONDS), which miss part of each dip. Broadie-Glasserman-Kou's
 * continuity correction prices that: a barrier monitored every dt behaves like a
 * continuous one moved further away by beta * sigma * sqrt(dt), beta = 0.5826.
 */
import type { PricePoint } from "../price";

const SECONDS_PER_YEAR = 365 * 24 * 3600;

/** Standard normal CDF (Abramowitz & Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf =
    1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/**
 * EWMA volatility per sqrt(second) from irregularly spaced prices.
 * Each interval contributes r^2/dt with decay 0.5^(dt/halfLife).
 */
export function ewmaSigma(points: PricePoint[], halfLifeSec = 6 * 3600, floorAnnual = 0.3): number {
  const floor = floorAnnual / Math.sqrt(SECONDS_PER_YEAR);
  const obs: { dt: number; v: number }[] = [];
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].t - points[i - 1].t;
    if (dt <= 0 || points[i].p <= 0 || points[i - 1].p <= 0) continue;
    const r = Math.log(points[i].p / points[i - 1].p);
    obs.push({ dt, v: (r * r) / dt });
  }
  if (obs.length === 0) return floor;
  const seed = obs.slice(0, 12);
  let v = seed.reduce((a, o) => a + o.v, 0) / seed.length;
  for (const o of obs) {
    const lambda = Math.pow(0.5, o.dt / halfLifeSec);
    v = lambda * v + (1 - lambda) * o.v;
  }
  return Math.max(Math.sqrt(v), floor);
}

export const BGK_BETA = 0.5826; // -zeta(1/2) / sqrt(2*pi)

/**
 * P(the post-trade portfolio loses more than maxDrawdown within horizonSec).
 * sampleSec > 0: the minimum is taken over samples every sampleSec (BGK correction).
 */
export function breachProbability(exposure: number, maxDrawdown: number, sigma: number, horizonSec: number, sampleSec = 0): number {
  if (exposure <= 0) return 0;
  const barrier = 1 - maxDrawdown / exposure;
  if (barrier <= 0) return 0; // even HBAR going to zero stays within budget
  const s = sigma * Math.sqrt(horizonSec);
  if (s <= 0) return 0;
  const shift = sampleSec > 0 ? BGK_BETA * sigma * Math.sqrt(sampleSec) : 0;
  return Math.min(1, 2 * normCdf((Math.log(barrier) - shift) / s));
}

/** The holdings after the trade valued at the oracle price: what VerdictMarketV2 resolves on. */
export function afterTradeAtPrice(pf: Portfolio, hbarToStable: boolean, amountIn: number, priceUsd: number): Portfolio {
  return hbarToStable
    ? { hbar: pf.hbar - Math.min(amountIn, pf.hbar), stable: pf.stable + Math.min(amountIn, pf.hbar) * priceUsd }
    : { hbar: pf.hbar + Math.min(amountIn, pf.stable) / priceUsd, stable: pf.stable - Math.min(amountIn, pf.stable) };
}

export type Portfolio = { hbar: number; stable: number }; // whole HBAR, whole USDC

/** Holdings right after the trade, using the router's quote for the output. */
export function afterTrade(pf: Portfolio, hbarToStable: boolean, amountIn: number, quotedOut: number): Portfolio {
  return hbarToStable
    ? { hbar: pf.hbar - amountIn, stable: pf.stable + quotedOut }
    : { hbar: pf.hbar + quotedOut, stable: pf.stable - amountIn };
}

export const exposureOf = (pf: Portfolio, priceUsd: number) => {
  const h = pf.hbar * priceUsd;
  const v = h + pf.stable;
  return v <= 0 ? 0 : h / v;
};

export type QuantInput = {
  vault: Portfolio; // before the trade
  hbarToStable: boolean;
  amountIn: number; // the proposal's maximum size, in the input token
  quotedOut: number; // output for amountIn, in the output token (v2: valued at the oracle price, like the contract)
  priceUsd: number; // oracle HBAR/USD
  history: PricePoint[];
  maxDrawdown: number; // e.g. 0.01
  horizonSec: number;
  sampleSec?: number; // spacing of the price samples the outcome is read from (0 = continuous)
  baseStakeHbar?: number;
};

export type QuantForecast = {
  p: number;
  pBps: number;
  stakeHbar: number;
  sigmaHorizon: number;
  exposure: number;
  breach: number;
  reason: string;
};

/**
 * The forecast is evaluated at the proposal's full size: VerdictMarketV2 resolves
 * the full proposal, whatever size actually ran.
 * p is kept within [0.01, 0.99]: the model is not certain of itself.
 */
export function quantForecast(x: QuantInput): QuantForecast {
  const sigma = ewmaSigma(x.history);
  const post = afterTrade(x.vault, x.hbarToStable, x.amountIn, x.quotedOut);
  const exposure = exposureOf(post, x.priceUsd);
  const breach = breachProbability(exposure, x.maxDrawdown, sigma, x.horizonSec, x.sampleSec ?? 0);
  const p = Math.min(0.99, Math.max(0.01, 1 - breach));
  const base = x.baseStakeHbar ?? 5;
  const stakeHbar = Math.round(base * (1 + Math.abs(2 * p - 1)) * 100) / 100;
  const sigmaHorizon = sigma * Math.sqrt(x.horizonSec);
  const pct = (v: number) => (v * 100).toFixed(2) + "%";
  const reason =
    `EWMA vol over ${(x.horizonSec / 3600).toFixed(1)}h ${pct(sigmaHorizon)}; ` +
    `post-trade HBAR exposure ${pct(exposure)}; budget ${pct(x.maxDrawdown)} breaks if HBAR falls ` +
    (exposure > x.maxDrawdown ? pct(x.maxDrawdown / exposure) : "more than 100%") +
    `; P(breach) ${pct(breach)}`;
  return { p, pBps: Math.round(p * 10_000), stakeHbar, sigmaHorizon, exposure, breach, reason };
}
