/**
 * The contract's settlement maths, mirrored for display (VerdictMarket.resolve / payoutOf):
 *   score_i   = 1 - (p_i - o)^2                      (scaled by SCORE_ONE = 1e8)
 *   A         = sum(stake_i * score_i)
 *   pool      = k * A                                 (the part of the pot paid by score)
 *   payout_i  = (T - pool) * s_i / T  +  (pool + subsidy) * s_i * score_i / A
 * Payouts plus the returned subsidy add up to everything staked.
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

function settle(forecasts: { pBps: number; stake: bigint }[], within: boolean, kBps: number, subsidy: bigint) {
  const T = forecasts.reduce((a, f) => a + f.stake, 0n);
  const A = forecasts.reduce((a, f) => a + f.stake * score(f.pBps, within), 0n);
  const pool = (A * BigInt(kBps)) / (BPS * SCORE_ONE);
  return forecasts.map((f) => {
    let amount = T === 0n ? 0n : ((T - pool) * f.stake) / T;
    if (A > 0n) amount += ((pool + subsidy) * f.stake * score(f.pBps, within)) / A;
    return amount;
  });
}

/** What a forecast in a resolved (or refunded) market pays, in tinybars; null while unsettled. */
export function payoutFor(m: MarketView, f: Forecast): bigint | null {
  if (m.state === State.Refunded) return f.stake;
  if (m.state !== State.Resolved) return null;
  const i = m.forecasts.indexOf(f);
  return settle(m.forecasts, m.outcome.withinBudget, m.policy.kBps, m.subsidy)[i];
}

/**
 * Payout preview for a new forecast (p, stake) on an open market, assuming no
 * one else joins: what it would pay if the vault stays within budget, and if not.
 */
export function previewPayout(m: MarketView, pBps: number, stake: bigint) {
  const all = [...m.forecasts.map((f) => ({ pBps: f.pBps, stake: f.stake })), { pBps, stake }];
  const k = m.policy.kBps;
  return {
    within: settle(all, true, k, m.subsidy).at(-1)!,
    breach: settle(all, false, k, m.subsidy).at(-1)!,
  };
}
