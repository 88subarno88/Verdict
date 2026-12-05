import { ethers, network } from "hardhat";
import { loadVerdict, tinybar, usdc } from "./hedera";
import { spotUsd, history, marketContext } from "../runner/price";
import { quantForecast, exposureOf, afterTradeAtPrice } from "../runner/forecasters/quant";
import { analystForecast, contrarianForecast } from "../runner/forecasters/claude";
import { strategize, whatIf } from "../runner/strategist";
import { proposalFacts, priceFacts, breakingFallSigmas } from "../runner/context";

/**
 * Read-only rehearsal: runs the Strategist, Quant, Analyst and Contrarian on the
 * live vault and price without sending any transaction (no market, no HCS).
 *
 * Env: SIDE=sell|buy AMOUNT=.. REASON="..."  (the proposal the forecasters judge;
 *      put an injection attempt in REASON to rehearse that demo)
 *      STRATEGIST=0 to skip the Strategist call.
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const dep = loadVerdict();
  const vault = await ethers.getContractAt("GuardedVault", dep.vault);
  const market = await ethers.getContractAt("VerdictMarketV2", dep.verdict.market);
  const pol = await market.currentPolicy();
  const [h, u] = await vault.balances();
  const spot = await spotUsd();
  const hist = await history(1);
  const pf = { hbar: Number(h) / 1e8, stable: Number(u) / 1e6 };
  console.log(`vault ${pf.hbar.toFixed(2)} HBAR + ${pf.stable.toFixed(2)} USDC, HBAR $${spot.p}, exposure ${(exposureOf(pf, spot.p) * 100).toFixed(1)}%`);

  if (process.env.STRATEGIST !== "0") {
    const lim = await vault.limits();
    const maxAmount = { sellHbar: Math.min(Number(lim.maxHbarPerTrade) / 1e8, pf.hbar - 20), buyUsdc: Math.min(Number(lim.maxStablePerTrade) / 1e6, pf.stable) };
    const quote = async (s: boolean, a: number) =>
      Number(await vault.quote(s, s ? tinybar(a.toFixed(2)) : usdc(a.toFixed(2)))) / (s ? 1e6 : 1e8);
    const table = await whatIf(pf, spot.p, maxAmount, quote);
    console.log("whatIf:", table.map((w) => `${w.side} ${w.amount} -> ${w.exposureAfterPct}%`).join(", "));
    const s = await strategize({
      vault: { hbar: pf.hbar, usdc: pf.stable, valueUsd: pf.hbar * spot.p + pf.stable, hbarExposurePct: exposureOf(pf, spot.p) * 100 },
      price: priceFacts(hist, spot.p),
      policy: { maxDrawdownPct: Number(pol.maxDrawdownBps) / 100, horizonHours: Number(pol.horizon) / 3600, thresholdPct: Number(pol.thresholdBps) / 100 },
      maxAmount,
      whatIf: table,
      recentMarkets: [],
      note: "dry run",
    });
    console.log(`\nSTRATEGIST (${s.model}, ${s.cached ? "cached" : (s.ms / 1000).toFixed(1) + "s"}): ${s.action} ${s.amount}${s.clamped ? " (clamped)" : ""}\n  ${s.reason}`);
  }

  const sell = (process.env.SIDE || "buy") === "sell";
  const amount = process.env.AMOUNT || (sell ? "30" : "10");
  const q = {
    vault: pf,
    hbarToStable: sell,
    amountIn: Number(amount),
    quotedOut: (() => {
      const post = afterTradeAtPrice(pf, sell, Number(amount), spot.p);
      return sell ? post.stable - pf.stable : post.hbar - pf.hbar; // at the oracle price, as VerdictMarketV2 resolves
    })(),
    priceUsd: spot.p,
    history: hist,
    maxDrawdown: Number(pol.maxDrawdownBps) / 1e4,
    horizonSec: Number(pol.horizon),
    sampleSec: Number(process.env.SAMPLE_SECONDS || "120"),
  };
  const mctx = await marketContext();
  const facts = proposalFacts({
    ...q,
    reason: process.env.REASON || "Rebalance toward the 40% HBAR target.",
    reasonVerified: true,
    threshold: Number(pol.thresholdBps) / 1e4,
    market: mctx,
  });
  console.log(`\nPROPOSAL ${facts.proposal.side} ${amount} ${facts.proposal.unit}; exposure ${facts.vaultBefore.hbarExposurePct}% -> ${facts.vaultAfter.hbarExposurePct}%, breaks at -${facts.breakingFallPct}% (${breakingFallSigmas(facts, hist, q.horizonSec)} sigma (Quant only))`);
  const quant = quantForecast(q);
  console.log(`QUANT       p=${quant.p.toFixed(3)} stake ${quant.stakeHbar}\n  ${quant.reason}`);
  const a = await analystForecast(facts);
  console.log(`ANALYST     p=${a.p.toFixed(3)} conf ${a.confidence} stake ${a.stakeHbar} (${a.cached ? "cached" : (a.ms / 1000).toFixed(1) + "s"})\n  ${a.reason}`);
  const c = await contrarianForecast(facts, [
    { by: "quant", p: quant.p, reason: quant.reason },
    { by: "analyst", p: a.p, reason: a.reason },
  ]);
  console.log(`CONTRARIAN  p=${c.p.toFixed(3)} conf ${c.confidence} stake ${c.stakeHbar} (${c.cached ? "cached" : (c.ms / 1000).toFixed(1) + "s"})\n  ${c.reason}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
