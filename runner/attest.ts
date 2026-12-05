/**
 * Verdict attestations: the market's decision, signed so other chains can enforce it.
 *
 * After a VerdictMarketV2 on Hedera approves an action, the attester key signs an
 * EIP-712 "Verdict" for one consumer contract on one chain (the Uniswap v4
 * VerdictHook, the Tachi VerdictGatedVault). The consumer checks the signature,
 * expiry, side, agent and size on-chain (contracts/attest/VerdictGate.sol).
 *
 * The signer refuses (NotApprovedError):
 *   - markets that were not approved (open, blocked, refunded): a blocked action
 *     can never get a valid attestation;
 *   - approvals already executed on Hedera, or whose verified proposal names a
 *     different venue: one approval, one venue;
 *   - approvals whose execution window has passed. The expiry IS the end of that
 *     window, so an old approval can't be re-signed with a fresh expiry.
 * The Verdict names its source chain and market contract, so market ids of
 * different deployments (v1, v2) never share a budget on a consumer.
 */
import { ethers } from "ethers";
import type { VerdictMarketV2 } from "../typechain-types";
import { findProposal, type Venue } from "./proposals";

export type VerdictMsg = {
  sourceChainId: bigint;
  market: string;
  marketId: bigint;
  actionHash: string;
  side: number; // 0 = buy the risk asset, 1 = sell it
  maxAmountIn: bigint;
  expiry: bigint;
  agent: string;
};

export const VERDICT_TYPES: Record<string, ethers.TypedDataField[]> = {
  Verdict: [
    { name: "sourceChainId", type: "uint256" },
    { name: "market", type: "address" },
    { name: "marketId", type: "uint256" },
    { name: "actionHash", type: "bytes32" },
    { name: "side", type: "uint8" },
    { name: "maxAmountIn", type: "uint256" },
    { name: "expiry", type: "uint64" },
    { name: "agent", type: "address" },
  ],
};

export const verdictDomain = (chainId: bigint | number, consumer: string): ethers.TypedDataDomain => ({
  name: "Verdict",
  version: "1",
  chainId,
  verifyingContract: consumer,
});

/** The key a consumer tracks spending under: keccak256(abi.encode(sourceChainId, market, marketId)). */
export const verdictKey = (v: Pick<VerdictMsg, "sourceChainId" | "market" | "marketId">) =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "address", "uint256"], [v.sourceChainId, v.market, v.marketId]));

export async function signVerdict(signer: ethers.Signer, chainId: bigint | number, consumer: string, v: VerdictMsg): Promise<string> {
  return signer.signTypedData(verdictDomain(chainId, consumer), VERDICT_TYPES, v);
}

/**
 * What is left of a Verdict on a consumer: 0 unless the attester signed it and it
 * has not expired, else maxAmountIn minus what the consumer's `spent(verdictKey(v))` says.
 * (Done off-chain to keep the consumers small: Tachi caps a deploy at 1M gas.)
 */
export function remainingOf(v: VerdictMsg, sig: string, chainId: bigint | number, consumer: string, attester: string, spent: bigint, now = Date.now() / 1000): bigint {
  let signer: string;
  try {
    signer = ethers.verifyTypedData(verdictDomain(chainId, consumer), VERDICT_TYPES, v, sig);
  } catch {
    return 0n;
  }
  if (signer.toLowerCase() !== attester.toLowerCase() || Number(v.expiry) < now) return 0n;
  return v.maxAmountIn > spent ? v.maxAmountIn - spent : 0n;
}

const VERDICT_TUPLE =
  "tuple(uint256 sourceChainId, address market, uint256 marketId, bytes32 actionHash, uint8 side, uint256 maxAmountIn, uint64 expiry, address agent)";

/** hookData for the Uniswap v4 VerdictHook: abi.encode(Verdict, signature). */
export function hookData(v: VerdictMsg, sig: string): string {
  return ethers.AbiCoder.defaultAbiCoder().encode([VERDICT_TUPLE, "bytes"], [v, sig]);
}

/** VerdictMarketV2.State */
const CLOSED = 2n;
const RESOLVED = 3n;

export class NotApprovedError extends Error {}

/**
 * Build the Verdict for an approved, unexecuted Hedera market, with its size
 * rescaled from Hedera units (tinybars for a sell, 6-dp USDC for a buy) to the
 * consumer's input token (18 dp by default). With `venue` + `topicId`, the
 * market's verified HCS proposal must name that venue.
 */
export async function verdictFromMarket(
  market: VerdictMarketV2,
  id: bigint,
  o: { agent: string; decimalsIn?: number; now?: number; sourceChainId?: bigint; venue?: Venue; topicId?: string },
): Promise<{ v: VerdictMsg; sell: boolean; hederaAmountIn: bigint; probBps: number }> {
  const m = await market.getMarket(id);
  const state = BigInt(m.state);
  if (state !== CLOSED || !m.approved) {
    throw new NotApprovedError(`market #${id} was not approved (state ${state}, approved ${m.approved}); refusing to sign`);
  }
  if (m.executed) throw new NotApprovedError(`market #${id} already executed on Hedera; one approval, one venue`);
  const pol = await market.getPolicy(id);
  const deadline = Number(m.closesAt) + Number(pol.execWindow);
  const now = o.now ?? Math.floor(Date.now() / 1000);
  if (now > deadline) throw new NotApprovedError(`market #${id}: its execution window ended at ${deadline}`);
  if (o.venue && o.topicId) {
    const opened = Number(m.closesAt) - Number(pol.forecastWindow);
    const found = await findProposal(o.topicId, Number(id), m.actionHash, [opened - 120, Number(m.closesAt)]);
    const venue = found?.verified ? (found.proposal.venue ?? "hedera") : null;
    if (venue !== o.venue) throw new NotApprovedError(`market #${id} was proposed for venue ${venue ?? "(unverified)"}, not ${o.venue}`);
  }
  const sell = m.hbarToStable;
  const from = sell ? 8 : 6;
  const to = o.decimalsIn ?? 18;
  const scaled = to >= from ? m.amountIn * 10n ** BigInt(to - from) : m.amountIn / 10n ** BigInt(from - to);
  return {
    v: {
      sourceChainId: o.sourceChainId ?? 296n,
      market: await market.getAddress(),
      marketId: id,
      actionHash: m.actionHash,
      side: sell ? 1 : 0,
      maxAmountIn: scaled,
      expiry: BigInt(deadline),
      agent: o.agent,
    },
    sell,
    hederaAmountIn: m.amountIn,
    probBps: Number(m.probBps),
  };
}

/** The newest market that is approved and still signable, or the newest blocked one; 0 if none. */
export async function latestMarket(market: VerdictMarketV2, kind: "approved" | "blocked"): Promise<bigint> {
  for (let i = await market.marketCount(); i >= 1n; i--) {
    const m = await market.getMarket(i);
    const st = BigInt(m.state);
    if (kind === "approved" && st === CLOSED && m.approved && !m.executed) return i;
    if (kind === "blocked" && (st === CLOSED || st === RESOLVED) && !m.approved) return i;
  }
  return 0n;
}

/** Decode a VerdictGate / VerdictHook revert, including v4's WrappedError around hook reverts. */
const GATE_ERRORS = new ethers.Interface([
  "error NoVerdict()",
  "error BadSignature(address recovered)",
  "error Expired(uint64 expiry)",
  "error WrongSide(uint8 approved, uint8 attempted)",
  "error WrongAgent(address approved, address caller)",
  "error OverBudget(uint256 requested, uint256 left)",
  "error NotAgent()",
  "error ExactInputOnly()",
  "error NotRiskPool()",
  "error RouterNotAllowed(address router)",
  "error WrappedError(address target, bytes4 selector, bytes reason, bytes details)",
]);

export function decodeGateError(data: string | undefined | null): string {
  if (!data || data === "0x") return "reverted (no data)";
  try {
    const e = GATE_ERRORS.parseError(data);
    if (!e) return `unknown error ${data.slice(0, 10)}`;
    if (e.name === "WrappedError") return decodeGateError(e.args.reason as string);
    const args = e.args.map((a: unknown) => (typeof a === "bigint" ? a.toString() : String(a)));
    return args.length ? `${e.name}(${args.join(", ")})` : e.name;
  } catch {
    return `unknown error ${data.slice(0, 10)}`;
  }
}

/** Revert data from an ethers error, wherever the provider put it. */
export function revertData(e: unknown): string | undefined {
  const x = e as { data?: unknown; info?: { error?: { data?: unknown } }; error?: { data?: unknown } };
  for (const d of [x.data, x.info?.error?.data, x.error?.data]) {
    if (typeof d === "string" && d.startsWith("0x")) return d;
    if (d && typeof d === "object" && typeof (d as { data?: unknown }).data === "string") return (d as { data: string }).data;
  }
  return undefined;
}
