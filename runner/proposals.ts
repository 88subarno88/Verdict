/**
 * Proposals: the chain stores only `actionHash`; the readable proposal (side,
 * amount, reason, author) goes to HCS. Anyone can check the HCS text against the
 * on-chain hash, so a reason cannot be swapped after forecasters have read it.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import type { VerdictMarket } from "../typechain-types";
import { GAS, appendLog } from "../scripts/hedera";
import { publish, readTopic, clip, type Hcs } from "./hcs";

export type Proposal = { side: "sell" | "buy"; amount: string; reason: string; by: string };

/** keccak256 of the canonical JSON (fixed key order). */
export const actionHashOf = (p: Proposal) =>
  ethers.id(JSON.stringify({ side: p.side, amount: p.amount, reason: p.reason, by: p.by }));

/** Propose on-chain, then publish the readable proposal to HCS. Returns the market id. */
export async function proposeAction(
  market: VerdictMarket,
  hcs: Hcs,
  topicId: string,
  p: Proposal,
  opts: { subsidyHbar?: string; extra?: Record<string, unknown> } = {},
): Promise<{ id: number; tx: string; seq: number }> {
  const proposal: Proposal = { ...p, reason: clip(p.reason, 400) };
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
  appendLog("verdict-log", { ...msg, hcsSeq: seq });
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
  const local = path.join(__dirname, "..", "deployments", "verdict-log.jsonl");
  if (candidates.length === 0 && fs.existsSync(local)) {
    for (const line of fs.readFileSync(local, "utf8").split("\n")) {
      if (!line.includes('"proposal"')) continue;
      const j = JSON.parse(line);
      if (j.k === "proposal" && j.id === id) candidates.push(j);
    }
  }
  for (const c of candidates) {
    const p: Proposal = { side: c.side, amount: String(c.amount), reason: String(c.reason ?? ""), by: String(c.by ?? "") };
    if (actionHashOf(p) === actionHash) return { proposal: p, verified: true };
  }
  const c = candidates[0];
  return c ? { proposal: { side: c.side, amount: String(c.amount), reason: String(c.reason ?? ""), by: String(c.by ?? "") }, verified: false } : null;
}
