import { ethers, network } from "hardhat";
import { loadVerdict, hashscanTx } from "./hedera";
import { connectHcs } from "../runner/hcs";
import { proposeAction, type Venue } from "../runner/proposals";

/**
 * Manual proposal (the Claude Strategist uses the same path from the keeper).
 * Env: SIDE=sell|buy (sell = HBAR -> USDC), AMOUNT=30 (whole units of the input
 * token), SUBSIDY=1 (HBAR paid to accurate forecasters), REASON="...", BY=manual,
 * VENUE=hedera|unichain|tachi (where the approved trade runs; not Hedera = carried as a signed Verdict).
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const dep = loadVerdict();
  const market = await ethers.getContractAt("VerdictMarketV2", dep.verdict.market);
  const side = (process.env.SIDE || "sell") === "sell" ? "sell" : "buy";
  const amount = process.env.AMOUNT || (side === "sell" ? "30" : "5");
  const hcs = await connectHcs();
  try {
    const r = await proposeAction(
      market,
      hcs,
      dep.verdict.topicId,
      {
        side,
        amount,
        reason: process.env.REASON || "manual test proposal",
        by: process.env.BY || "manual",
        venue: (process.env.VENUE as Venue) || "hedera",
      },
      { subsidyHbar: process.env.SUBSIDY || "1" },
    );
    console.log(`market #${r.id}: ${side} up to ${amount}`, hashscanTx(r.tx), "HCS seq", r.seq);
  } finally {
    hcs.client.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
