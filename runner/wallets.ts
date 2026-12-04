/**
 * House forecaster wallets, derived deterministically from the main key:
 *   key(role) = keccak256(mainKey || "verdict:" + role)
 * No extra secrets are stored anywhere; the same .env always gives the same
 * addresses. Each role is a separate Hedera account (created on first funding),
 * so each builds its own track record in the ForecasterRegistry.
 */
import { ethers } from "ethers";

export const ROLES = ["quant", "analyst", "contrarian", "whale"] as const;
export type Role = (typeof ROLES)[number];

/**
 * "guest" is a test bettor that is deliberately NOT a house forecaster: the
 * dashboard shows it as an ordinary address, like any human with a wallet.
 */
/**
 * Non-forecaster keys, also derived from the main key:
 *   attester : signs Verdict attestations for other chains (holds no funds)
 */
export type ExtraRole = "guest" | "attester";

export function roleWallet(role: Role | ExtraRole, provider?: ethers.Provider): ethers.Wallet {
  const raw = process.env.HEDERA_PRIVATE_KEY;
  if (!raw) throw new Error("HEDERA_PRIVATE_KEY is not set");
  const main = raw.startsWith("0x") ? raw : "0x" + raw;
  const pk = ethers.keccak256(ethers.concat([main, ethers.toUtf8Bytes("verdict:" + role)]));
  return new ethers.Wallet(pk, provider);
}
