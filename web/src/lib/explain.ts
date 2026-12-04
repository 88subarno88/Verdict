/**
 * "Why approved / blocked" for a decision card, built only from on-chain state
 * and the HCS audit trail. Deterministic: no page ever calls an LLM.
 */
import { State, type MarketView } from "./chain";
import type { Entry } from "./hcs";
import { amountIn, amountOut, duration, hbar, pct, usdPrice } from "./format";

export type Tone = "open" | "approved" | "blocked" | "breach" | "pending";

export type Verdict = { label: string; tone: Tone; steps: string[] };

/** Live aggregate P of a market (bps), as the contract computes it. */
export const liveP = (m: MarketView) => (m.weightSum === 0n ? 0 : Number(m.weightedP / m.weightSum));

export const sizeShare = (pBps: number, thetaBps: number) => (pBps <= thetaBps ? 0 : (pBps - thetaBps) / (10_000 - thetaBps));

export function verdictOf(m: MarketView, h: { proposal?: Entry; decision?: Entry; resolve?: Entry; backfill?: Entry }): Verdict {
  const pol = m.policy;
  const P = m.state === State.Open ? liveP(m) : m.probBps;
  const side = m.sell ? `sell up to ${amountIn(m, m.maxAmountIn)}` : `buy HBAR with up to ${amountIn(m, m.maxAmountIn)}`;
  const who = String(h.proposal?.msg.by ?? "proposer");
  const question = `that the vault stays within a ${pct(pol.maxDrawdownBps, 0)} drawdown over ${duration(pol.horizon)}`;
  const label = who === "strategist" ? "The Strategist (Claude)" : who === "manual" ? "The operator (a manual proposal)" : who === "attack-demo" ? "An attacker (demo: a compromised proposer with an injected reason)" : `The ${who}`;
  const steps = [`${label} asked to ${side}.`];

  const n = m.forecasts.length;
  if (n > 0) steps.push(`${n} forecaster${n > 1 ? "s" : ""} staked ${hbar(m.totalStake)} HBAR. Weighted P = ${pct(P)} ${question}.`);

  if (m.state === State.Open) {
    const share = sizeShare(P, pol.thresholdBps);
    steps.push(
      share > 0
        ? `If it closed now: P ≥ θ ${pct(pol.thresholdBps, 0)}, so it would run at ${(share * 100).toFixed(0)}% of the request.`
        : `If it closed now: P is below θ ${pct(pol.thresholdBps, 0)}${n < pol.minForecasters ? ` (and the quorum of ${pol.minForecasters} is not met)` : ""}, so it would be blocked.`,
    );
    return { label: "Open", tone: "open", steps };
  }

  if (m.state === State.Refunded) {
    const expired = h.decision?.msg.expired === true;
    const quorum = n >= pol.minForecasters && m.totalStake >= pol.minTotalStake;
    if (expired) steps.push("It was approved but not executed in time, so every stake was refunded.");
    else if (!quorum) steps.push(`Only ${n} of the ${pol.minForecasters} forecasters required took part, so nothing traded and all stakes were refunded.`);
    else steps.push(`P ${pct(P)} is not above the owner's bar θ ${pct(pol.thresholdBps, 0)}, so nothing traded and all stakes were refunded.`);
    return { label: expired ? "Expired" : "Blocked", tone: "blocked", steps };
  }

  const share = sizeShare(P, pol.thresholdBps);
  steps.push(
    `P ≥ θ ${pct(pol.thresholdBps, 0)}, so it was approved at (P − θ)/(1 − θ) = ${(share * 100).toFixed(0)}% of the request: ${amountIn(m, m.amountIn)}.`,
  );
  if (m.state === State.Approved) return { label: "Approved", tone: "approved", steps };

  steps.push(`Swapped ${amountIn(m, m.amountIn)} → ${amountOut(m, m.amountOut)} on SaucerSwap with HBAR at ${usdPrice(m.outcome.startPrice)}.`);
  if (m.state === State.Executed) {
    steps.push(`Measuring: the outcome is known ${duration(pol.horizon)} after execution.`);
    return { label: "Executed", tone: "pending", steps };
  }

  const o = m.outcome;
  const fall = o.startPrice > 0n ? (Number(o.startPrice - o.minPrice) / Number(o.startPrice)) * 100 : 0;
  steps.push(
    `Lowest HBAR price in that ${duration(pol.horizon)}: ${usdPrice(o.minPrice)} (−${fall.toFixed(2)}%). ` +
      `The vault lost at most ${pct(o.drawdownBps, 2)}: ${o.withinBudget ? "inside" : "OUTSIDE"} the ${pct(pol.maxDrawdownBps, 0)} budget.`,
  );
  if (h.backfill) steps.push("Part of the horizon had no keeper price sample; the gap was filled from CoinGecko's 5-minute history (published on HCS).");
  steps.push(
    o.withinBudget
      ? "Forecasters paid by a quadratic scoring rule: the higher their p, the more they earned."
      : "Forecasters paid by a quadratic scoring rule: those who warned of the risk earned the most.",
  );
  return { label: o.withinBudget ? "Within budget" : "Breached", tone: o.withinBudget ? "approved" : "breach", steps };
}
