import { ethers, network } from "hardhat";
import { GAS, loadDeployment, tinybar, usdc, fmtHbar, fmtUsdc, hashscanTx } from "./hedera";

/**
 * Owner-only: move funds from the vault to the owner account.
 * Env: HBAR=0 USDC=0 (whole units).
 *
 * Used once on testnet to make the vault HBAR-heavy: the testnet pool trades at
 * ~50x the real HBAR price, so the test USDC would otherwise dominate the vault's
 * real value and no trade could ever threaten the risk budget.
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const [owner] = await ethers.getSigners();
  const vault = await ethers.getContractAt("GuardedVault", loadDeployment().vault);
  const h = tinybar(process.env.HBAR || "0");
  const u = usdc(process.env.USDC || "0");
  const tx = await vault.withdraw(owner.address, h, u, { gasLimit: GAS.associate });
  await tx.wait();
  const [hb, ub] = await vault.balances();
  console.log(`withdrew ${fmtHbar(h)} HBAR + ${fmtUsdc(u)} USDC`, hashscanTx(tx.hash));
  console.log(`vault now ${fmtHbar(hb)} HBAR, ${fmtUsdc(ub)} USDC`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
