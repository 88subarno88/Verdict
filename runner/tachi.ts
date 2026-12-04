/**
 * Tachi (EVM on Bitcoin signet) helpers: a key derived from the main key, gas
 * paid in sats from that key's VTXOs, and one transaction at a time.
 *
 * Tachi facts (docs.tachibtc.com/evm, checked 2026-12-04): Cancun rules, chain id
 * 0x54434849 ("TCHI"), at most 1,000,000 gas per transaction, gas price in
 * millisats (min 1, so 1,000 gas = 1 sat), no native value inside contracts.
 * A reverted transaction is still applied and recorded (status 0).
 */
import { ethers } from "ethers";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  TachiClient,
  buildCallTx,
  buildDeployTx,
  evmAddressFromPubKey,
  evmTxHash,
  maxGasFeeSats,
  signEVMTx,
  type EVMReceipt,
} from "@tachibtc/tachi-sdk-ts";

export const TACHI_RPC = process.env.TACHI_RPC_URL || "https://rpc-signet.tachibtc.com";
export const TACHI_EXPLORER = "https://signet.tachibtcscan.com";
export const MAX_GAS = 1_000_000n;

export type TachiAccount = { client: TachiClient; pubKey: string; address: string; sign: (h: Uint8Array) => Uint8Array };

/** key = keccak256(mainKey || "verdict:tachi"), like the house wallets; no new secret on disk. */
export function tachiAccount(): TachiAccount {
  const raw = process.env.HEDERA_PRIVATE_KEY;
  if (!raw) throw new Error("HEDERA_PRIVATE_KEY is not set");
  const main = raw.startsWith("0x") ? raw : "0x" + raw;
  const pk = ethers.getBytes(ethers.keccak256(ethers.concat([main, ethers.toUtf8Bytes("verdict:tachi")])));
  const pubKey = Buffer.from(schnorr.getPublicKey(pk)).toString("hex"); // x-only; owns the VTXOs
  return {
    client: new TachiClient({ baseUrl: TACHI_RPC }),
    pubKey,
    address: ethers.getAddress(evmAddressFromPubKey(pubKey)), // msg.sender on Tachi
    sign: (h) => schnorr.sign(h, pk),
  };
}

export async function spendable(a: TachiAccount): Promise<{ ids: string[]; total: bigint }> {
  const { vtxos } = await a.client.getAddressVtxos(a.pubKey);
  const coins = vtxos.filter((v) => !v.spent && !v.locked);
  return { ids: coins.map((v) => v.id), total: coins.reduce((s, v) => s + BigInt(v.amount), 0n) };
}

async function waitForReceipt(a: TachiAccount, hash: string): Promise<EVMReceipt> {
  for (let i = 0; i < 90; i++) {
    try {
      return await a.client.getEvmReceipt(hash.replace(/^0x/, ""));
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`no Tachi receipt for ${hash} after 90 s`);
}

export class TachiRevert extends Error {
  constructor(public data: string | undefined, public reason: string) {
    super(reason);
  }
}

/**
 * Deploy (initCode) or call (to + data). Gas is sized by simulation unless
 * gasLimit is given; `expectRevert` skips the simulation so a rejected action is
 * mined and recorded. Returns the receipt even when it reverted.
 */
export async function sendEvm(
  a: TachiAccount,
  build: { initCode: string } | { to: string; data: string },
  o: { gasLimit?: bigint; expectRevert?: boolean } = {},
): Promise<{ receipt: EVMReceipt; hash: string; link: string }> {
  let gasLimit = o.gasLimit;
  if (!gasLimit) {
    const sim = await a.client.evmCall("initCode" in build ? { from: a.address, data: build.initCode } : { from: a.address, to: build.to, data: build.data });
    if (sim.status !== 1) throw new TachiRevert(sim.return_data, sim.error ?? "simulation failed");
    gasLimit = BigInt(Math.ceil(sim.gas_used * 1.25)) + 10_000n;
    if (gasLimit > MAX_GAS) gasLimit = MAX_GAS;
  }
  const { ids, total } = await spendable(a);
  const fee = maxGasFeeSats({ gasLimit, gasPrice: 1n });
  if (total < fee) throw new Error(`Tachi key ${a.pubKey} holds ${total} sats in VTXOs; this transaction needs up to ${fee}`);
  const common = { inputs: ids, outputs: [{ owner: a.pubKey, amount: total - fee }], pubKey: a.pubKey, nonce: await a.client.getEvmNonce(a.pubKey), gasLimit, gasPrice: 1n };
  const tx = await signEVMTx("initCode" in build ? buildDeployTx({ ...common, initCode: build.initCode }) : buildCallTx({ ...common, ...build }), a.sign);
  const res = (await a.client.sendEvmTx(tx)) as { result?: { code: number; log: string } };
  if (res.result && res.result.code !== 0) throw new Error(`Tachi rejected the transaction: ${res.result.log}`);
  const hash = await evmTxHash(tx);
  const receipt = await waitForReceipt(a, hash);
  if (receipt.status !== 1 && !o.expectRevert) throw new TachiRevert(receipt.return_data, receipt.error ?? "reverted");
  return { receipt, hash, link: `${TACHI_EXPLORER}/tx/${hash.replace(/^0x/, "")}` };
}

/** eth_call equivalent (free). */
export async function readEvm(a: TachiAccount, to: string, data: string): Promise<string> {
  const r = await a.client.evmCall({ from: a.address, to, data });
  if (r.status !== 1) throw new TachiRevert(r.return_data, r.error ?? "call failed");
  return r.return_data ?? "0x";
}
