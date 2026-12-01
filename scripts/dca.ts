import { ethers, network } from "hardhat";
import fs from "node:fs";
import path from "node:path";
import { GAS, loadDeployment, tinybar, usdc, fmtHbar, fmtUsdc, hashscanTx } from "./hedera";

/**
 * Rule-based DCA keeper (the pre-hackathon "agent": no AI, fixed rules).
 *
 * Each run:
 *   1. If the vault holds >= DCA_USDC of USDC, buy HBAR with DCA_USDC.
 *   2. Otherwise, top up USDC by selling TOPUP_HBAR of HBAR.
 * minOut = on-chain quote minus SLIPPAGE_BPS (must be within the vault's maxSlippageBps).
 * The vault itself enforces size, daily caps, cooldown and slippage — a buggy or
 * compromised keeper cannot exceed them.
 *
 * Env: DCA_USDC (default 5), TOPUP_HBAR (default 20), SLIPPAGE_BPS (default 50),
 *      LOOP_MINUTES (optional; if set, repeats forever).
 */
const DCA_USDC = usdc(process.env.DCA_USDC || "5");
const TOPUP_HBAR = tinybar(process.env.TOPUP_HBAR || "20");
const SLIPPAGE_BPS = BigInt(process.env.SLIPPAGE_BPS || "50");
const LOG = path.join(__dirname, "..", "deployments", "dca-log.jsonl");

async function runOnce() {
  const dep = loadDeployment();
  const vault = await ethers.getContractAt("GuardedVault", dep.vault);
  const [hbarBal, usdcBal] = await vault.balances();
  console.log(`vault: ${fmtHbar(hbarBal)} HBAR, ${fmtUsdc(usdcBal)} USDC`);

  if (await vault.paused()) {
    console.log("vault paused; skipping");
    return;
  }
  const last = await vault.lastTradeAt();
  const lim = await vault.limits();
  const readyAt = Number(last) + Number(lim.cooldown);
  const now = Math.floor(Date.now() / 1000);
  if (last !== 0n && now < readyAt) {
    console.log(`cooldown: ready in ${readyAt - now}s; skipping`);
    return;
  }

  const buy = usdcBal >= DCA_USDC;
  const amountIn = buy ? DCA_USDC : TOPUP_HBAR;
  const quoted: bigint = await vault.quote(!buy, amountIn);
  const minOut = (quoted * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  const reason = buy ? "dca:buy-hbar" : "dca:topup-usdc";

  const tx = buy
    ? await vault.buyHbar(amountIn, minOut, reason, { gasLimit: GAS.swap })
    : await vault.sellHbar(amountIn, minOut, reason, { gasLimit: GAS.swap });
  const rc = await tx.wait();
  const ev = rc?.logs
    .map((l) => {
      try {
        return vault.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .find((e) => e?.name === "Traded");
  const out: bigint = ev ? ev.args.amountOut : 0n;

  const line = {
    at: new Date().toISOString(),
    action: reason,
    amountIn: buy ? fmtUsdc(amountIn) + " USDC" : fmtHbar(amountIn) + " HBAR",
    amountOut: buy ? fmtHbar(out) + " HBAR" : fmtUsdc(out) + " USDC",
    quoted: buy ? fmtHbar(quoted) : fmtUsdc(quoted),
    tx: tx.hash,
  };
  fs.appendFileSync(LOG, JSON.stringify(line) + "\n");
  console.log(line, hashscanTx(tx.hash));
}

async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const loopMin = process.env.LOOP_MINUTES ? Number(process.env.LOOP_MINUTES) : 0;
  do {
    try {
      await runOnce();
    } catch (e: any) {
      console.error("run failed:", e.shortMessage ?? e.message);
      if (!loopMin) throw e;
    }
    if (loopMin) await new Promise((r) => setTimeout(r, loopMin * 60_000));
  } while (loopMin);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
