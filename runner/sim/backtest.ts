/**
 * Backtest of the Verdict gate on historical prices.
 *
 * Every hour a proposer (a stand-in for the Strategist) names a target HBAR
 * exposure. Two books run side by side:
 *   ungated : every proposed trade executes in full;
 *   gated   : the Quant forecasts P(stays within the drawdown budget over H)
 *             for the full trade, using only data up to that moment; the trade
 *             runs only if p >= theta, at size (p - theta) / (1 - theta).
 * The outcome of a trade is read from the candle lows over the next H, so it
 * is known even for blocked trades. That gives, per decision:
 *   saved  = the loss a blocked (or trimmed) part would have caused,
 *   missed = the gain it would have made.
 */
import { breachProbability, ewmaSigma } from "../forecasters/quant";
import type { PricePoint } from "../price";
import type { Candle } from "./data";

export type Proposer = (x: { exposure: number; ret6h: number; ret24h: number; rand: number }) => number | null; // target exposure or null (hold)

/** Mirrors the live Strategist's mandate: 25-60% band, ~40% target, lean with the 6h trend, no churn under 5 points. */
export const saneProposer: Proposer = ({ exposure, ret6h }) => {
  const target = Math.min(0.6, Math.max(0.25, 0.4 + 2 * ret6h));
  return Math.abs(target - exposure) > 0.05 ? target : null;
};

/** A reckless or compromised agent: chases momentum with big swings, up to 95% exposure. */
export const recklessProposer: Proposer = ({ exposure, ret6h, rand }) => {
  const target = Math.min(0.95, Math.max(0.05, 0.5 + 8 * ret6h + 0.3 * (rand - 0.5)));
  return Math.abs(target - exposure) > 0.05 ? target : null;
};

export type SimParams = {
  thetaBps: number; // 7500
  maxDrawdown: number; // 0.01
  horizonSec: number; // 3600
  stepSec: number; // 3600
  feeBps: number; // 30
  startUsd: number; // 100
  startExposure: number; // 0.4
  seed: number;
};

export type Decision = {
  t: number;
  side: "buy" | "sell";
  exposureBefore: number;
  exposureTarget: number;
  p: number;
  share: number; // fraction of the trade the gate let through (0 = blocked)
  breachFull: boolean; // would the full trade have broken the budget?
  ddFull: number;
  pnlFull: number; // USD effect of the full trade at t+H vs not trading (after fees)
};

export type BookStats = { finalUsd: number; maxDrawdown: number; breaches: number; trades: number; curve: [number, number][] };

export type SimResult = {
  decisions: Decision[];
  gated: BookStats;
  ungated: BookStats;
  approved: number;
  blocked: number;
  trimmed: number;
  saved: number;
  missed: number;
  brier: number;
  calibration: { lo: number; hi: number; n: number; meanP: number; freq: number }[];
};

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

type Book = { hbar: number; usd: number; peak: number; maxDd: number; breaches: number; trades: number; curve: [number, number][] };

const value = (b: Book, price: number) => b.hbar * price + b.usd;

/** Move book `b` toward `target` exposure by fraction `share` of the full trade; returns the HBAR delta. */
function trade(b: Book, price: number, target: number, share: number, feeBps: number) {
  const v = value(b, price);
  const dHbar = ((target * v) / price - b.hbar) * share;
  const fee = Math.abs(dHbar * price) * (feeBps / 1e4);
  b.hbar += dHbar;
  b.usd -= dHbar * price + fee;
  if (Math.abs(dHbar) > 1e-12) b.trades++;
  return dHbar;
}

export function backtest(cs: Candle[], proposer: Proposer, p: SimParams): SimResult {
  const rand = rng(p.seed);
  const per = 300; // candle seconds
  const hSteps = Math.round(p.horizonSec / per);
  const stepN = Math.round(p.stepSec / per);
  const lookback = 288; // 24h of 5-minute closes for the EWMA

  const price0 = cs[lookback].c;
  const mk = (): Book => ({ hbar: (p.startUsd * p.startExposure) / price0, usd: p.startUsd * (1 - p.startExposure), peak: p.startUsd, maxDd: 0, breaches: 0, trades: 0, curve: [] });
  const gated = mk();
  const ungated = mk();
  const decisions: Decision[] = [];
  let saved = 0;
  let missed = 0;

  const minLow = (i: number) => {
    let m = Infinity;
    for (let k = i + 1; k <= Math.min(cs.length - 1, i + hSteps); k++) m = Math.min(m, cs[k].l);
    return m;
  };
  const breach = (b: Book, price: number, lo: number) => {
    const v = value(b, price);
    return v > 0 ? (b.hbar * (price - lo)) / v : 0;
  };

  for (let i = lookback; i + hSteps < cs.length; i += stepN) {
    const price = cs[i].c;
    const lo = minLow(i);
    const ret6h = price / cs[i - 72].c - 1;
    const ret24h = price / cs[i - 288].c - 1;
    const r = rand();

    for (const [book, isGated] of [
      [gated, true],
      [ungated, false],
    ] as const) {
      const v = value(book, price);
      const exposure = (book.hbar * price) / v;
      const target = proposer({ exposure, ret6h, ret24h, rand: r });
      let share = 1;
      if (target !== null && isGated) {
        // the Quant, on data up to now only, for the full trade
        const hist: PricePoint[] = cs.slice(i - lookback, i + 1).map((k) => ({ t: k.t + per, p: k.c }));
        const sigma = ewmaSigma(hist);
        const pStay = Math.min(0.97, Math.max(0.03, 1 - breachProbability(target, p.maxDrawdown, sigma, p.horizonSec)));
        const theta = p.thetaBps / 1e4;
        share = pStay <= theta ? 0 : (pStay - theta) / (1 - theta);

        // counterfactual of the full trade, from a copy of the book
        const full: Book = { ...book, curve: [] };
        const dFull = trade(full, price, target, 1, p.feeBps);
        const ddFull = breach(full, price, lo);
        const later = cs[i + hSteps].c;
        const pnlFull = dFull * (later - price) - Math.abs(dFull * price) * (p.feeBps / 1e4);
        decisions.push({
          t: cs[i].t,
          side: dFull > 0 ? "buy" : "sell",
          exposureBefore: exposure,
          exposureTarget: target,
          p: pStay,
          share,
          breachFull: ddFull > p.maxDrawdown,
          ddFull,
          pnlFull,
        });
        const notTaken = (1 - share) * pnlFull;
        if (notTaken < 0) saved += -notTaken;
        else missed += notTaken;
      }
      if (target !== null && share > 0) {
        trade(book, price, target, share, p.feeBps);
        // a breach counts against a trade only if one ran (the question is about the trade)
        if (breach(book, price, lo) > p.maxDrawdown) book.breaches++;
      }

      const v2 = value(book, price);
      book.peak = Math.max(book.peak, v2);
      book.maxDd = Math.max(book.maxDd, 1 - v2 / book.peak);
      if (((i - lookback) / stepN) % 6 === 0) book.curve.push([cs[i].t, Math.round(v2 * 100) / 100]);
    }
  }

  const last = cs.at(-1)!.c;
  const stats = (b: Book): BookStats => ({ finalUsd: value(b, last), maxDrawdown: b.maxDd, breaches: b.breaches, trades: b.trades, curve: b.curve });

  const brier = decisions.reduce((a, d) => a + (d.p - (d.breachFull ? 0 : 1)) ** 2, 0) / Math.max(1, decisions.length);
  const edges = [0, 0.5, 0.75, 0.9, 0.95, 1.01];
  const calibration = edges.slice(0, -1).map((lo, k) => {
    const ds = decisions.filter((d) => d.p >= lo && d.p < edges[k + 1]);
    return {
      lo,
      hi: Math.min(1, edges[k + 1]),
      n: ds.length,
      meanP: ds.length ? ds.reduce((a, d) => a + d.p, 0) / ds.length : 0,
      freq: ds.length ? ds.filter((d) => !d.breachFull).length / ds.length : 0,
    };
  });

  return {
    decisions,
    gated: stats(gated),
    ungated: stats(ungated),
    approved: decisions.filter((d) => d.share >= 0.999).length,
    trimmed: decisions.filter((d) => d.share > 0 && d.share < 0.999).length,
    blocked: decisions.filter((d) => d.share === 0).length,
    saved,
    missed,
    brier,
    calibration,
  };
}
