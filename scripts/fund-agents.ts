import { ethers, network } from "hardhat";
import { GAS, hashscanTx } from "./hedera";
import { ROLES, roleWallet, type Role } from "../runner/wallets";

/**
 * Tops up the house forecaster wallets from the main account.
 * The first transfer to a new address creates its Hedera account (a "hollow"
 * account that completes itself on its first transaction).
 *
 * Env: ROLES=quant,analyst,contrarian (default; "whale" is funded only for the
 * attack demo), TARGET_HBAR=60 (top up to this balance).
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const [owner] = await ethers.getSigners();
  const roles = (process.env.ROLES || "quant,analyst,contrarian").split(",").map((r) => r.trim()) as Role[];
  const target = ethers.parseEther(process.env.TARGET_HBAR || "60");

  for (const role of roles) {
    if (!ROLES.includes(role)) throw new Error(`unknown role ${role}`);
    const w = roleWallet(role, ethers.provider);
    const bal = await ethers.provider.getBalance(w.address);
    if (bal >= target) {
      console.log(`${role.padEnd(10)} ${w.address} has ${ethers.formatEther(bal)} HBAR; ok`);
      continue;
    }
    // the relay takes 18-decimal values but Hedera only has tinybars: round down to 1e10
    const amount = ((target - bal) / 10n ** 10n) * 10n ** 10n;
    const tx = await owner.sendTransaction({ to: w.address, value: amount, gasLimit: GAS.transfer });
    await tx.wait();
    console.log(`${role.padEnd(10)} ${w.address} +${ethers.formatEther(amount)} HBAR`, hashscanTx(tx.hash));
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
