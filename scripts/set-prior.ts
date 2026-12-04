import { ethers, network } from "hardhat";
import { GAS, loadVerdict, hashscanTx } from "./hedera";

/**
 * Owner-only: the ForecasterRegistry prior that new forecasters start from.
 *   weight = (n0*s0 + sum(1 - 4*Brier)) / (n0 + n), clamped to [cMin, 100%]
 * A low s0 means a new address (a whale, a Sybil) must earn its influence.
 * Env: N0 S0_BPS CMIN_BPS (any subset).
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const registry = await ethers.getContractAt("ForecasterRegistry", loadVerdict().verdict.registry);
  const cur = await registry.prior();
  const next = {
    n0: Number(process.env.N0 || cur.n0),
    s0Bps: Number(process.env.S0_BPS || cur.s0Bps),
    cMinBps: Number(process.env.CMIN_BPS || cur.cMinBps),
  };
  const tx = await registry.setPrior(next, { gasLimit: GAS.admin });
  await tx.wait();
  console.log(`prior n0=${next.n0} s0=${next.s0Bps} bps cMin=${next.cMinBps} bps`, hashscanTx(tx.hash));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
