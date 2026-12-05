/**
 * Backtest of the Verdict gate on historical prices.
 *
 * Every hour a proposer (a stand-in for the Strategist) names a target HBAR
 * exposure. Several books run on the same prices, each with its own copy of
 * the proposer (so each proposes from its own exposure):
 *   none    : every proposed trade executes in full (no gate);
 *   gate    : the deployed VerdictMarketV2 rule. The Quant forecasts P(stays
 *             within the drawdown budget over H) for the full trade, using only
 *             data up to that moment, p clamped to [0.01, 0.99]. Buys (exposure
 *             up) are blocked if p <= theta, else run at
 *             min(1, (p - theta) / (fullSize - theta)); sells (exposure down,
 *             which can only lower the drawdown) always run in full;
 *   v1      : the previous rule, kept for comparison: p in [0.03, 0.97], both
 *             sides sized (p - theta) / (1 - theta), blocked at p <= theta;
 *   binary  : the same Quant p, all or nothing at theta; sells always pass;
 *   fixed70 : no model, every trade runs at 70% of its size;
 *   matched : no model, every trade runs at the gate's average fill, so the
 *             trading volume roughly matches the gate's (the fair P&L baseline).
 *
 * Breaches are counted two ways:
 *   hourly breaches (primary): every hour, whether or not a trade ran, does
 *     the whole portfolio lose more than the budget within the next hour
 *     (read from the 5-minute candle lows)?
 *   trade breaches: the same check, counted only in hours where a trade ran.
 *
 * Gate decisions also record the full trade's counterfactual, for the Quant's
 * calibration table, and saved / missed (kept for reference; they mostly
 * measure trading volume, so they are not a headline).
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
  fullSizeBps: number; // 9500: VerdictMarketV2 runs a buy in full at p >= fullSize
  maxDrawdown: number; // 0.01
  horizonSec: number; // 3600
  stepSec: number; // 3600
  feeBps: number; // 30
  startUsd: number; // 100
  startExposure: number; // 0.4
  seed: number;
};

export type Policy = { kind: "none" } | { kind: "gate" } | { kind: "v1" } | { kind: "binary" } | { kind: "fixed"; fill: number };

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

export type BookStats = {
  finalUsd: number;
  maxDrawdown: number;
  hourlyBreaches: number; // hours where the whole portfolio broke the budget within the next hour
  hours: number;
  tradeBreaches: number; // the same, only in hours where a trade ran
  trades: number;
  proposals: number;
  avgFill: number; // mean fraction of a proposed trade that ran (blocked = 0)
  turnover: number; // USD traded
  avgExposure: number;
  curve: [number, number][];
};

type BookRun = { stats: BookStats; hourly: { t: number; breach: boolean }[]; decisions: Decision[] };

export type BookName = "none" | "gate" | "v1" | "binary" | "fixed70" | "matched";

export type Ci = { point: number; lo: number; hi: number; resamples: number; blockHours: number };

export type WindowResult = { from: number; to: number; matchedFill: number; books: Record<BookName, Omit<BookStats, "curve">> };

export type SimResult = {
  decisions: Decision[];
  books: Record<BookName, BookStats>;
  matchedFill: number;
  approved: number;
  blocked: number;
  trimmed: number;
  saved: number;
  missed: number;
  brier: number;
  calibration: { lo: number; hi: number; n: number; meanP: number; freq: number }[];
  /** Relative reduction in hourly breaches (1 - gate/other), 1-day block bootstrap. */
  ci: { gateVsNone: Ci; gateVsMatched: Ci };
  windows: WindowResult[];
};

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** The same series with every log return negated (trend flipped, same volatility). */
export function mirrorCandles(cs: Candle[]): Candle[] {
  const k = cs[0].c ** 2;
  return cs.map((c) => ({ t: c.t, o: k / c.o, h: k / c.l, l: k / c.h, c: k / c.c }));
}

type Book = { hbar: number; usd: number; peak: number; maxDd: number };
const value = (b: Book, price: number) => b.hbar * price + b.usd;

const PER = 300; // candle seconds
const LOOKBACK = 288; // 24h of 5-minute closes for the EWMA

/** Runs one book over candle indices [from, to). */
function runBook(cs: Candle[], proposer: Proposer, policy: Policy, p: SimParams, from: number, to: number, sigmaAt: (i: number) => number): BookRun {
  const rand = rng(p.seed);
  const hSteps = Math.round(p.horizonSec / PER);
  const stepN = Math.round(p.stepSec / PER);
  const theta = p.thetaBps / 1e4;
  const fullSize = p.fullSizeBps / 1e4;
  const fee = p.feeBps / 1e4;

  const price0 = cs[from].c;
  const b: Book = { hbar: (p.startUsd * p.startExposure) / price0, usd: p.startUsd * (1 - p.startExposure), peak: p.startUsd, maxDd: 0 };
  const stats: BookStats = { finalUsd: 0, maxDrawdown: 0, hourlyBreaches: 0, hours: 0, tradeBreaches: 0, trades: 0, proposals: 0, avgFill: 0, turnover: 0, avgExposure: 0, curve: [] };
  const hourly: BookRun["hourly"] = [];
  const decisions: Decision[] = [];
  let fillSum = 0;
  let expSum = 0;

  const minLow = (i: number) => {
    let m = Infinity;
    for (let k = i + 1; k <= Math.min(cs.length - 1, i + hSteps); k++) m = Math.min(m, cs[k].l);
    return m;
  };
  const loss = (hbar: number, usd: number, price: number, lo: number) => {
    const v = hbar * price + usd;
    return v > 0 ? (hbar * (price - lo)) / v : 0;
  };

  let step = 0;
  for (let i = from; i < to && i + hSteps < cs.length; i += stepN, step++) {
    const price = cs[i].c;
    const lo = minLow(i);
    const ret6h = price / cs[i - 72].c - 1;
    const ret24h = price / cs[i - 288].c - 1;
    const r = rand();
    const v = value(b, price);
    const exposure = (b.hbar * price) / v;
    const target = proposer({ exposure, ret6h, ret24h, rand: r });

    if (target !== null) {
      stats.proposals++;
      let share = 1;
      if (policy.kind === "fixed") share = policy.fill;
      else if (policy.kind !== "none") {
        // the Quant, on data up to now only, for the full trade (outcomes come from
        // 5-minute lows, close to the continuous minimum, so no sampling correction)
        const breach = breachProbability(target, p.maxDrawdown, sigmaAt(i), p.horizonSec);
        const derisk = target < exposure; // a sell can only lower the drawdown
        let pStay: number;
        if (policy.kind === "v1") {
          // v1 rule: p in [0.03, 0.97], both sides sized (p - theta) / (1 - theta)
          pStay = Math.min(0.97, Math.max(0.03, 1 - breach));
          share = pStay <= theta ? 0 : (pStay - theta) / (1 - theta);
        } else {
          // VerdictMarketV2: p in [0.01, 0.99]; sells pass in full; buys blocked at p <= theta
          pStay = Math.min(0.99, Math.max(0.01, 1 - breach));
          if (derisk) share = 1;
          else if (pStay <= theta) share = 0;
          else share = policy.kind === "binary" ? 1 : Math.min(1, (pStay - theta) / (fullSize - theta));
        }
        if (policy.kind === "gate") {
          // counterfactual of the full trade
          const dFull = (target * v) / price - b.hbar;
          const hFull = b.hbar + dFull;
          const uFull = b.usd - dFull * price - Math.abs(dFull * price) * fee;
          const ddFull = loss(hFull, uFull, price, lo);
          const pnlFull = dFull * (cs[i + hSteps].c - price) - Math.abs(dFull * price) * fee;
          decisions.push({ t: cs[i].t, side: dFull > 0 ? "buy" : "sell", exposureBefore: exposure, exposureTarget: target, p: pStay, share, breachFull: ddFull > p.maxDrawdown, ddFull, pnlFull });
        }
      }
      fillSum += share;
      const dHbar = ((target * v) / price - b.hbar) * share;
      if (Math.abs(dHbar) > 1e-12) {
        b.hbar += dHbar;
        b.usd -= dHbar * price + Math.abs(dHbar * price) * fee;
        stats.trades++;
        stats.turnover += Math.abs(dHbar * price);
        if (loss(b.hbar, b.usd, price, lo) > p.maxDrawdown) stats.tradeBreaches++;
      }
    }

    const v2 = value(b, price);
    const breach = loss(b.hbar, b.usd, price, lo) > p.maxDrawdown;
    if (breach) stats.hourlyBreaches++;
    hourly.push({ t: cs[i].t, breach });
    stats.hours++;
    expSum += (b.hbar * price) / v2;
    b.peak = Math.max(b.peak, v2);
    b.maxDd = Math.max(b.maxDd, 1 - v2 / b.peak);
    if (step % 6 === 0) stats.curve.push([cs[i].t, Math.round(v2 * 100) / 100]);
  }

  // value at the end of the window (last candle when the window runs to the end of the data)
  const endPrice = to >= cs.length - hSteps ? cs.at(-1)!.c : cs[to].c;
  stats.finalUsd = value(b, endPrice);
  stats.maxDrawdown = b.maxDd;
  stats.avgFill = stats.proposals ? fillSum / stats.proposals : 0;
  stats.avgExposure = stats.hours ? expSum / stats.hours : 0;
  return { stats, hourly, decisions };
}

/** Relative reduction 1 - Σa/Σb with a paired block bootstrap over days. */
function bootstrap(a: BookRun["hourly"], b: BookRun["hourly"], seed: number, resamples = 500, blockHours = 24): Ci {
  const blocks: [number, number][] = [];
  for (let k = 0; k < a.length; k += blockHours) {
    let x = 0;
    let y = 0;
    for (let j = k; j < Math.min(a.length, k + blockHours); j++) {
      x += a[j].breach ? 1 : 0;
      y += b[j].breach ? 1 : 0;
    }
    blocks.push([x, y]);
  }
  const red = (xs: [number, number][]) => {
    const sa = xs.reduce((s, z) => s + z[0], 0);
    const sb = xs.reduce((s, z) => s + z[1], 0);
    return sb > 0 ? 1 - sa / sb : 0;
  };
  const rand = rng(seed);
  const out: number[] = [];
  for (let r = 0; r < resamples; r++) {
    const pick: [number, number][] = [];
    for (let k = 0; k < blocks.length; k++) pick.push(blocks[Math.floor(rand() * blocks.length)]);
    out.push(red(pick));
  }
  out.sort((x, y) => x - y);
  const q = (f: number) => out[Math.min(out.length - 1, Math.max(0, Math.round(f * (out.length - 1))))];
  return { point: red(blocks), lo: q(0.05), hi: q(0.95), resamples, blockHours };
}

const noCurve = ({ curve: _c, ...s }: BookStats) => s;

function runAll(cs: Candle[], proposer: Proposer, p: SimParams, from: number, to: number, sigmaAt: (i: number) => number) {
  const none = runBook(cs, proposer, { kind: "none" }, p, from, to, sigmaAt);
  const gate = runBook(cs, proposer, { kind: "gate" }, p, from, to, sigmaAt);
  const v1 = runBook(cs, proposer, { kind: "v1" }, p, from, to, sigmaAt);
  const binary = runBook(cs, proposer, { kind: "binary" }, p, from, to, sigmaAt);
  const fixed70 = runBook(cs, proposer, { kind: "fixed", fill: 0.7 }, p, from, to, sigmaAt);
  const matchedFill = gate.stats.avgFill;
  const matched = runBook(cs, proposer, { kind: "fixed", fill: matchedFill }, p, from, to, sigmaAt);
  return { none, gate, v1, binary, fixed70, matched, matchedFill };
}

export function backtest(cs: Candle[], proposer: Proposer, p: SimParams, windows = 3): SimResult {
  const hSteps = Math.round(p.horizonSec / PER);
  const stepN = Math.round(p.stepSec / PER);
  const sig = new Map<number, number>();
  const sigmaAt = (i: number) => {
    let s = sig.get(i);
    if (s === undefined) {
      const hist: PricePoint[] = cs.slice(i - LOOKBACK, i + 1).map((k) => ({ t: k.t + PER, p: k.c }));
      s = ewmaSigma(hist);
      sig.set(i, s);
    }
    return s;
  };

  const end = cs.length - hSteps;
  const all = runAll(cs, proposer, p, LOOKBACK, end, sigmaAt);
  const decisions = all.gate.decisions;

  let saved = 0;
  let missed = 0;
  for (const d of decisions) {
    const notTaken = (1 - d.share) * d.pnlFull;
    if (notTaken < 0) saved += -notTaken;
    else missed += notTaken;
  }

  // equal windows of whole steps, each a fresh book ($100 at the start exposure)
  const steps = Math.ceil((end - LOOKBACK) / stepN);
  const per = Math.ceil(steps / windows);
  const win: WindowResult[] = [];
  for (let w = 0; w < windows; w++) {
    const a = LOOKBACK + w * per * stepN;
    const z = Math.min(end, LOOKBACK + (w + 1) * per * stepN);
    if (a >= z) break;
    const r = runAll(cs, proposer, p, a, z, sigmaAt);
    win.push({
      from: cs[a].t,
      to: cs[Math.min(cs.length - 1, z)].t,
      matchedFill: r.matchedFill,
      books: { none: noCurve(r.none.stats), gate: noCurve(r.gate.stats), v1: noCurve(r.v1.stats), binary: noCurve(r.binary.stats), fixed70: noCurve(r.fixed70.stats), matched: noCurve(r.matched.stats) },
    });
  }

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
    books: { none: all.none.stats, gate: all.gate.stats, v1: all.v1.stats, binary: all.binary.stats, fixed70: all.fixed70.stats, matched: all.matched.stats },
    matchedFill: all.matchedFill,
    approved: decisions.filter((d) => d.share >= 0.999).length,
    trimmed: decisions.filter((d) => d.share > 0 && d.share < 0.999).length,
    blocked: decisions.filter((d) => d.share === 0).length,
    saved,
    missed,
    brier,
    calibration,
    ci: { gateVsNone: bootstrap(all.gate.hourly, all.none.hourly, p.seed), gateVsMatched: bootstrap(all.gate.hourly, all.matched.hourly, p.seed + 1) },
    windows: win,
  };
}
