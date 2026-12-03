import { ethers, network } from "hardhat";
import { GAS, loadVerdict, tinybar, usdc, hashscanTx, appendLog } from "./hedera";
import { connectHcs, publish, clip } from "../runner/hcs";

/**
 * Manual proposal (until the Claude Strategist takes over).
 * Env: SIDE=sell|buy (sell = HBAR -> USDC), AMOUNT=30 (whole units of the input
 * token), SUBSIDY=1 (HBAR paid to accurate forecasters), REASON="...".
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const dep = loadVerdict();
  const market = await ethers.getContractAt("VerdictMarket", dep.verdict.market);
  const sell = (process.env.SIDE || "sell") === "sell";
  const amount = process.env.AMOUNT || (sell ? "30" : "5");
  const maxAmountIn = sell ? tinybar(amount) : usdc(amount);
  const reason = clip(process.env.REASON || "manual test proposal", 400);
  const proposal = { side: sell ? "sell" : "buy", amount, reason, by: "manual" };
  const actionHash = ethers.id(JSON.stringify(proposal));

  const tx = await market.propose(sell, maxAmountIn, actionHash, {
    value: ethers.parseEther(process.env.SUBSIDY || "1"),
    gasLimit: GAS.propose,
  });
  await tx.wait();
  const id = await market.marketCount();
  const m = await market.getMarket(id);

  const hcs = await connectHcs();
  try {
    const seq = await publish(hcs, dep.verdict.topicId, {
      k: "proposal",
      id: Number(id),
      ...proposal,
      hash: actionHash,
      closesAt: Number(m.closesAt),
      tx: tx.hash,
    });
    appendLog("verdict-log", { k: "proposal", id: Number(id), ...proposal, tx: tx.hash, hcsSeq: seq });
    console.log(`market #${id}: ${proposal.side} up to ${amount}`, hashscanTx(tx.hash), "HCS seq", seq);
  } finally {
    hcs.client.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
