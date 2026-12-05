import { ethers, network } from "hardhat";
import { GAS, loadVerdict, hashscanTx } from "./hedera";

/**
 * Owner-only: the ForecasterRegistryV2 prior.
 *   c = s0 + kappa * sum(stake * (Brier(P) - Brier(p))) / (priorStake + sum(stake)), clamped to [cMin, 100%]
 * Env (any subset): S0_BPS CMIN_BPS KAPPA PRIOR_STAKE VETERAN_STAKE (HBAR)
 * Also TRUST=0x..,0x.. (UNTRUST=1 to remove): mark known agents as non-newcomers.
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const registry = await ethers.getContractAt("ForecasterRegistryV2", loadVerdict().verdict.registry);
  if (process.env.TRUST) {
    for (const a of process.env.TRUST.split(",")) {
      const tx = await registry.setTrusted(a.trim(), !process.env.UNTRUST, { gasLimit: GAS.admin });
      await tx.wait();
      console.log(`trusted ${a.trim()} = ${!process.env.UNTRUST}`, hashscanTx(tx.hash));
    }
    return;
  }
  const cur = await registry.prior();
  const hb = (k: string, d: bigint) => (process.env[k] ? ethers.parseUnits(process.env[k]!, 8) : d);
  const next = {
    s0Bps: Number(process.env.S0_BPS || cur.s0Bps),
    cMinBps: Number(process.env.CMIN_BPS || cur.cMinBps),
    kappa: Number(process.env.KAPPA || cur.kappa),
    priorStake: hb("PRIOR_STAKE", cur.priorStake),
    veteranStake: hb("VETERAN_STAKE", cur.veteranStake),
  };
  const tx = await registry.setPrior(next, { gasLimit: GAS.admin });
  await tx.wait();
  console.log(
    `prior s0=${next.s0Bps} bps cMin=${next.cMinBps} bps kappa=${next.kappa} priorStake=${Number(next.priorStake) / 1e8} HBAR veteranStake=${Number(next.veteranStake) / 1e8} HBAR`,
    hashscanTx(tx.hash),
  );
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
