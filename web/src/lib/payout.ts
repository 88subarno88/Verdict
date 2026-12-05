/**
 * The contracts' settlement maths, mirrored for display.
 *
 * Both versions pay each forecaster by Lambert et al.'s weighted-score wagering
 * mechanism with the quadratic score s = 1 - (p - o)^2:
 *   base_i = stake_i * (1 + k * (s_i - A/T)),  A = sum(stake * s), T = sum(stake)
 * (strictly proper, the bases add up to T). The subsidy differs:
 *   v2: subsidy * counted_i * s_i / sum(counted)    (fixed rate; the unpaid rest goes back)
 *   v1: subsidy * stake_i * s_i / A                  (ratio share)
 */
import { State, type Forecast, type MarketView } from "./chain";

const BPS = 10_000n;
const SCORE_ONE = BPS * BPS;

export const score = (pBps: number, within: boolean) => {
  const o = within ? BPS : 0n;
  const p = BigInt(pBps);
  const d = p > o ? p - o : o - p;
  return SCORE_ONE - d * d;
};

type F = { pBps: number; stake: bigint; counted: bigint };

function settle(version: 1 | 2, forecasts: F[], within: boolean, kBps: number, subsidy: bigint) {
  const T = forecasts.reduce((a, f) => a + f.stake, 0n);
  const C = forecasts.reduce((a, f) => a + f.counted, 0n);
  const A = forecasts.reduce((a, f) => a + f.stake * score(f.pBps, within), 0n);
  const k = BigInt(kBps);
  return forecasts.map((f) => {
    if (T === 0n) return 0n;
    const sc = score(f.pBps, within);
    if (version === 2) {
      const denom = BPS * SCORE_ONE * T;
      let amount = (f.stake * (denom + k * sc * T - k * A)) / denom;
      if (subsidy > 0n && C > 0n) amount += (subsidy * f.counted * sc) / (C * SCORE_ONE);
      return amount;
    }
    const pool = (A * k) / (BPS * SCORE_ONE);
    let amount = ((T - pool) * f.stake) / T;
    if (A > 0n) amount += ((pool + subsidy) * f.stake * sc) / A;
    return amount;
  });
}

/** What a forecast in a settled market pays, in tinybars; null while unsettled. */
export function payoutFor(m: MarketView, f: Forecast): bigint | null {
  if (m.state === State.Refunded) return f.stake;
  if (m.state !== State.Resolved) return null;
  const i = m.forecasts.indexOf(f);
  return settle(m.version, m.forecasts, m.outcome.withinBudget, m.policy.kBps, m.subsidy)[i];
}

/**
 * Payout preview for a new forecast (p, stake) on an open market, assuming no
 * one else joins: what it would pay if the vault stays within budget, and if not.
 */
export function previewPayout(m: MarketView, pBps: number, stake: bigint) {
  const cap = m.policy.influenceCap;
  const counted = cap > 0n && stake > cap ? cap : stake;
  const all: F[] = [...m.forecasts.map((f) => ({ pBps: f.pBps, stake: f.stake, counted: f.counted })), { pBps, stake, counted }];
  const k = m.policy.kBps;
  return {
    within: settle(m.version, all, true, k, m.subsidy).at(-1)!,
    breach: settle(m.version, all, false, k, m.subsidy).at(-1)!,
  };
}
