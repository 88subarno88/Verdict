/**
 * Proposals: the chain stores only `actionHash`; the readable proposal (side,
 * amount, reason, author) goes to HCS. Anyone can check the HCS text against the
 * on-chain hash, so a reason cannot be swapped after forecasters have read it.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import type { VerdictMarketV2 } from "../typechain-types";
import { GAS, VERDICT_LOG, appendLog } from "../scripts/hedera";
import { publish, readTopic, clip, type Hcs } from "./hcs";

/**
 * venue: where the approved trade runs. "hedera" (default) = the keeper executes it
 * through the GuardedVault; "unichain" / "tachi" = the approval is carried to that
 * chain as a signed Verdict and is NOT executed on Hedera (one approval, one venue).
 */
export type Venue = "hedera" | "unichain" | "tachi";
export type Proposal = { side: "sell" | "buy"; amount: string; reason: string; by: string; venue?: Venue };

/** keccak256 of the canonical JSON (fixed key order; venue only when not Hedera, so v1 hashes still verify). */
export const actionHashOf = (p: Proposal) =>
  ethers.id(
    JSON.stringify({
      side: p.side,
      amount: p.amount,
      reason: p.reason,
      by: p.by,
      ...(p.venue && p.venue !== "hedera" ? { venue: p.venue } : {}),
    }),
  );

const asProposal = (c: any): Proposal => ({
  side: c.side,
  amount: String(c.amount),
  reason: String(c.reason ?? ""),
  by: String(c.by ?? ""),
  ...(c.venue && c.venue !== "hedera" ? { venue: c.venue as Venue } : {}),
});

/** Propose on-chain, then publish the readable proposal to HCS. Returns the market id. */
export async function proposeAction(
  market: VerdictMarketV2,
  hcs: Hcs,
  topicId: string,
  p: Proposal,
  opts: { subsidyHbar?: string; extra?: Record<string, unknown> } = {},
): Promise<{ id: number; tx: string; seq: number }> {
  const proposal: Proposal = asProposal({ ...p, reason: clip(p.reason, 400) });
  const sell = proposal.side === "sell";
  const maxAmountIn = ethers.parseUnits(proposal.amount, sell ? 8 : 6);
  const actionHash = actionHashOf(proposal);
  const tx = await market.propose(sell, maxAmountIn, actionHash, {
    value: ethers.parseEther(opts.subsidyHbar ?? "1"),
    gasLimit: GAS.propose,
  });
  await tx.wait();
  const id = Number(await market.marketCount());
  const m = await market.getMarket(id);
  const msg = { k: "proposal" as const, id, ...proposal, ...(opts.extra ?? {}), hash: actionHash, closesAt: Number(m.closesAt), tx: tx.hash };
  const seq = await publish(hcs, topicId, msg);
  appendLog(VERDICT_LOG, { ...msg, hcsSeq: seq });
  return { id, tx: tx.hash, seq };
}

/**
 * The readable proposal of market `id`, verified against its on-chain hash.
 * Looks on HCS around the proposal time, then in the local log.
 */
export async function findProposal(
  topicId: string,
  id: number,
  actionHash: string,
  aroundSec: [number, number],
): Promise<{ proposal: Proposal; verified: boolean } | null> {
  const candidates: Proposal[] = [];
  try {
    for (const e of await readTopic(topicId, aroundSec[0], aroundSec[1])) {
      if (e.msg.k === "proposal" && e.msg.id === id) candidates.push(e.msg as unknown as Proposal);
    }
  } catch {
    // mirror node hiccup: fall back to the local log
  }
  const local = path.join(__dirname, "..", "deployments", `${VERDICT_LOG}.jsonl`);
  if (candidates.length === 0 && fs.existsSync(local)) {
    for (const line of fs.readFileSync(local, "utf8").split("\n")) {
      if (!line.includes('"proposal"')) continue;
      const j = JSON.parse(line);
      if (j.k === "proposal" && j.id === id) candidates.push(j);
    }
  }
  for (const c of candidates) {
    const p = asProposal(c);
    if (actionHashOf(p) === actionHash) return { proposal: p, verified: true };
  }
  const c = candidates[0];
  return c ? { proposal: asProposal(c), verified: false } : null;
}
