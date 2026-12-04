/**
 * Verdict attestations: the market's decision, signed so other chains can enforce it.
 *
 * After a VerdictMarket on Hedera approves an action, the attester key signs an
 * EIP-712 "Verdict" for one consumer contract on one chain (the Uniswap v4
 * VerdictHook, the Tachi VerdictGatedVault). The consumer checks the signature,
 * expiry, side, agent and size on-chain (contracts/attest/VerdictGate.sol).
 *
 * The signer refuses markets that were not approved (open, refunded/blocked),
 * so a blocked action can never get a valid attestation.
 */
import { ethers } from "ethers";
import type { VerdictMarket } from "../typechain-types";

export type VerdictMsg = {
  marketId: bigint;
  actionHash: string;
  side: number; // 0 = buy the risk asset, 1 = sell it
  maxAmountIn: bigint;
  expiry: bigint;
  agent: string;
};

export const VERDICT_TYPES: Record<string, ethers.TypedDataField[]> = {
  Verdict: [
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

export async function signVerdict(signer: ethers.Signer, chainId: bigint | number, consumer: string, v: VerdictMsg): Promise<string> {
  return signer.signTypedData(verdictDomain(chainId, consumer), VERDICT_TYPES, v);
}

/**
 * What is left of a Verdict on a consumer: 0 unless the attester signed it and it
 * has not expired, else maxAmountIn minus what the consumer's `spent(marketId)` says.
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

/** hookData for the Uniswap v4 VerdictHook: abi.encode(Verdict, signature). */
export function hookData(v: VerdictMsg, sig: string): string {
  return ethers.AbiCoder.defaultAbiCoder().encode(
    ["tuple(uint256 marketId, bytes32 actionHash, uint8 side, uint256 maxAmountIn, uint64 expiry, address agent)", "bytes"],
    [v, sig],
  );
}

/** Market states (VerdictMarket.State). */
const APPROVED = 2n;
const RESOLVED = 4n;

export class NotApprovedError extends Error {}

/**
 * Build the Verdict for an approved Hedera market, with its size rescaled from
 * Hedera units (tinybars for a sell, 6-dp USDC for a buy) to the consumer's
 * input token (18 dp by default).
 */
export async function verdictFromMarket(
  market: VerdictMarket,
  id: bigint,
  o: { agent: string; ttlSec?: number; decimalsIn?: number; now?: number },
): Promise<{ v: VerdictMsg; sell: boolean; hederaAmountIn: bigint; probBps: number }> {
  const m = await market.getMarket(id);
  const state = BigInt(m.state);
  if (state < APPROVED || state > RESOLVED) {
    throw new NotApprovedError(`market #${id} was not approved (state ${state}); refusing to sign`);
  }
  const sell = m.hbarToStable;
  const from = sell ? 8 : 6;
  const to = o.decimalsIn ?? 18;
  const scaled = to >= from ? m.amountIn * 10n ** BigInt(to - from) : m.amountIn / 10n ** BigInt(from - to);
  const now = o.now ?? Math.floor(Date.now() / 1000);
  return {
    v: {
      marketId: id,
      actionHash: m.actionHash,
      side: sell ? 1 : 0,
      maxAmountIn: scaled,
      expiry: BigInt(now + (o.ttlSec ?? 3600)),
      agent: o.agent,
    },
    sell,
    hederaAmountIn: m.amountIn,
    probBps: Number(m.probBps),
  };
}

/** The newest market in a state range (approved..resolved = 2..4, refunded/blocked = 5); 0 if none. */
export async function latestMarket(market: VerdictMarket, states: bigint[]): Promise<bigint> {
  for (let i = await market.marketCount(); i >= 1n; i--) {
    if (states.includes(BigInt((await market.getMarket(i)).state))) return i;
  }
  return 0n;
}
export const APPROVED_STATES = [2n, 3n, 4n];
export const BLOCKED_STATES = [5n];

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
