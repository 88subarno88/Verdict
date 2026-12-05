/**
 * "Why approved / blocked" for a decision card, built only from on-chain state
 * and the HCS audit trail. Deterministic: no page ever calls an LLM.
 */
import { State, type MarketView, type Policy } from "./chain";
import type { Entry } from "./hcs";
import { amountIn, amountOut, duration, hbar, pct, usdPrice } from "./format";

export type Tone = "open" | "approved" | "blocked" | "breach" | "pending";

export type Verdict = { label: string; tone: Tone; steps: string[] };

/** Live aggregate P of a market (bps), as the contract computes it (newcomer cap included). */
export const liveP = (m: MarketView) => (m.weightSum === 0n ? 0 : Number(m.weightedP / m.weightSum));

/** Share of the request that runs at P: 0 up to θ, linear to 1 at fullSize (v1: at 100%). */
export const sizeShare = (pBps: number, pol: Pick<Policy, "thresholdBps" | "fullSizeBps">) => {
  if (pBps <= pol.thresholdBps) return 0;
  if (pBps >= pol.fullSizeBps) return 1;
  return (pBps - pol.thresholdBps) / (pol.fullSizeBps - pol.thresholdBps);
};

/** Share of the request a market would run at P, given its side and policy. */
export const shareFor = (m: Pick<MarketView, "sell" | "policy">, pBps: number) => (m.sell && m.policy.derisk ? (pBps > 0 ? 1 : 0) : sizeShare(pBps, m.policy));

const ruleText = (pol: Policy) =>
  pol.fullSizeBps >= 10_000 ? `(P − θ)/(1 − θ)` : `(P − θ)/(${pct(pol.fullSizeBps, 0)} − θ), full size from ${pct(pol.fullSizeBps, 0)}`;

export function verdictOf(m: MarketView, h: { proposal?: Entry; decision?: Entry; resolve?: Entry; backfill?: Entry }): Verdict {
  const pol = m.policy;
  const P = m.state === State.Open ? liveP(m) : m.probBps;
  const side = m.sell ? `sell up to ${amountIn(m, m.maxAmountIn)}` : `buy HBAR with up to ${amountIn(m, m.maxAmountIn)}`;
  const who = String(h.proposal?.msg.by ?? "proposer");
  const venue = String(h.proposal?.msg.venue ?? "hedera");
  const question =
    m.version === 2
      ? `that the vault, with the full trade done, stays within a ${pct(pol.maxDrawdownBps, 0)} drawdown over ${duration(pol.horizon)}`
      : `that the vault stays within a ${pct(pol.maxDrawdownBps, 0)} drawdown over ${duration(pol.horizon)}`;
  const label =
    who === "strategist"
      ? "The Strategist (Claude)"
      : who === "manual"
        ? "The operator (a manual proposal)"
        : who === "agent-kit"
          ? "An agent through the Hedera Agent Kit plugin"
          : who === "attack-demo"
          ? "An attacker (demo: a compromised proposer with an injected reason)"
          : `The ${who}`;
  const steps = [`${label} asked to ${side}${venue !== "hedera" ? ` on ${venue === "unichain" ? "Uniswap v4 (Unichain)" : "Tachi"}` : ""}.`];

  const n = m.forecasts.length;
  const newcomers = m.forecasts.filter((f) => f.newcomer).length;
  if (n > 0)
    steps.push(
      `${n} forecaster${n > 1 ? "s" : ""} staked ${hbar(m.totalStake)} HBAR. Weighted P = ${pct(P)} ${question}.` +
        (newcomers > 0 && pol.newcomerShareBps < 10_000 ? ` Newcomers (${newcomers}) together count for at most ${pct(pol.newcomerShareBps, 0)} of it.` : ""),
    );

  if (m.state === State.Open) {
    const share = shareFor(m, P);
    const quorum = n >= pol.minForecasters;
    steps.push(
      share > 0 && quorum
        ? `If it closed now: ${m.sell && pol.derisk ? "a sell only lowers HBAR exposure, so it would run in full" : `P > θ ${pct(pol.thresholdBps, 0)}, so it would run at ${(share * 100).toFixed(0)}% of the request`}.`
        : `If it closed now: ${!quorum ? `the quorum of ${pol.minForecasters} is not met` : `P is not above θ ${pct(pol.thresholdBps, 0)}`}, so it would be blocked.`,
    );
    return { label: "Open", tone: "open", steps };
  }

  if (m.state === State.Refunded) {
    const expired = h.decision?.msg.expired === true;
    const abandoned = h.decision?.msg.abandoned === true;
    const quorum = n >= pol.minForecasters && m.totalStake >= pol.minTotalStake;
    if (abandoned) steps.push("The keeper never settled it in time, so anyone could refund it: every stake went back.");
    else if (expired) steps.push("It was approved but not executed in time, so every stake was refunded.");
    else if (!quorum || m.version === 2) steps.push(`Not enough established forecasters took part (quorum ${pol.minForecasters}), so nothing traded and all stakes were refunded.`);
    else steps.push(`P ${pct(P)} is not above the owner's bar θ ${pct(pol.thresholdBps, 0)}, so nothing traded and all stakes were refunded.`);
    return { label: expired ? "Expired" : abandoned ? "Refunded" : "No quorum", tone: "blocked", steps };
  }

  // decided: approved (and maybe executed) or blocked
  if (!m.approved) {
    steps.push(`P ${pct(P)} is not above the owner's bar θ ${pct(pol.thresholdBps, 0)}: BLOCKED, nothing traded.`);
    if (m.version === 2)
      steps.push(
        `The market is still settled on what the full trade would have done (counterfactual), so the forecasters who warned are paid${
          m.state === State.Blocked ? `: outcome known ${duration(Math.max(0, pol.horizon))} after close` : ""
        }.`,
      );
  } else {
    const share = m.maxAmountIn > 0n ? Number((m.amountIn * 10_000n) / m.maxAmountIn) / 100 : 0;
    steps.push(
      m.sell && pol.derisk
        ? `Approved in full: a sell only lowers HBAR exposure (${amountIn(m, m.amountIn)}).`
        : `P > θ ${pct(pol.thresholdBps, 0)}, so approved at ${ruleText(pol)} = ${share.toFixed(0)}% of the request: ${amountIn(m, m.amountIn)}.`,
    );
    if (m.executed)
      steps.push(
        `Swapped ${amountIn(m, m.amountIn)} → ${amountOut(m, m.amountOut)}${venue === "hedera" ? " on SaucerSwap" : ""}${
          m.outcome.startPrice > 0n ? `; HBAR was ${usdPrice(m.outcome.startPrice)} at ${m.version === 2 ? "close" : "execution"}` : ""
        }.`,
      );
    else if (venue !== "hedera") steps.push(`Carried to ${venue === "unichain" ? "Uniswap v4 on Unichain" : "Tachi"} as a signed Verdict (not executed on Hedera).`);
  }

  if (m.state === State.Approved) return { label: "Approved", tone: "approved", steps };
  if (m.state === State.Blocked) return { label: "Blocked", tone: "blocked", steps };
  if (m.state === State.Executed) {
    steps.push(`Measuring: the outcome is known ${duration(pol.horizon)} after ${m.version === 2 ? "close" : "execution"}.`);
    return { label: "Executed", tone: "pending", steps };
  }

  const o = m.outcome;
  const fall = o.startPrice > 0n ? (Number(o.startPrice - o.minPrice) / Number(o.startPrice)) * 100 : 0;
  const base = m.version === 2 ? "With the full trade, the vault would have lost" : "The vault lost";
  steps.push(
    `Lowest HBAR price in that ${duration(pol.horizon)}: ${usdPrice(o.minPrice)} (−${fall.toFixed(2)}%). ` +
      `${base} at most ${pct(o.drawdownBps, 2)}: ${o.withinBudget ? "inside" : "OUTSIDE"} the ${pct(pol.maxDrawdownBps, 0)} budget` +
      (o.holdDrawdownBps !== null ? ` (holding still: ${pct(o.holdDrawdownBps, 2)})` : "") +
      ".",
  );
  if (h.backfill) steps.push("Part of the horizon had no keeper price sample; the gap was filled from CoinGecko's 5-minute history (published on HCS).");
  steps.push(
    o.withinBudget
      ? `Forecasters paid by a strictly proper wagering rule (Lambert et al.): the higher their p, the more they earned${!m.approved ? " (the block was too cautious this time)" : ""}.`
      : `Forecasters paid by a strictly proper wagering rule (Lambert et al.): those who warned of the risk earned the most${!m.approved ? " (the block was right)" : ""}.`,
  );
  if (!m.approved) return { label: o.withinBudget ? "Blocked · would've been safe" : "Blocked · right call", tone: o.withinBudget ? "blocked" : "approved", steps };
  return { label: o.withinBudget ? "Within budget" : "Breached", tone: o.withinBudget ? "approved" : "breach", steps };
}
