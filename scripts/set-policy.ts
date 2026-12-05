import { ethers, network } from "hardhat";
import { GAS, loadVerdict, hashscanTx } from "./hedera";

/**
 * Owner-only: change fields of the market policy (applies to markets proposed afterwards;
 * open markets keep the policy they were proposed under).
 * Env (any subset): THRESHOLD_BPS FULL_SIZE_BPS MAX_DD_BPS K_BPS NEWCOMER_SHARE_BPS MIN_FORECASTERS
 *   WINDOW HORIZON EXEC_WINDOW RESOLVE_GRACE DERISK=0|1 INFLUENCE_CAP (HBAR counted towards P per forecaster)
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const market = await ethers.getContractAt("VerdictMarketV2", loadVerdict().verdict.market);
  const cur = await market.currentPolicy();
  const n = (k: string, d: bigint | number) => (process.env[k] ? Number(process.env[k]) : Number(d));
  const next = {
    thresholdBps: n("THRESHOLD_BPS", cur.thresholdBps),
    fullSizeBps: n("FULL_SIZE_BPS", cur.fullSizeBps),
    maxDrawdownBps: n("MAX_DD_BPS", cur.maxDrawdownBps),
    kBps: n("K_BPS", cur.kBps),
    newcomerShareBps: n("NEWCOMER_SHARE_BPS", cur.newcomerShareBps),
    minForecasters: n("MIN_FORECASTERS", cur.minForecasters),
    fastLanePerDay: Number(cur.fastLanePerDay),
    derisk: process.env.DERISK ? process.env.DERISK === "1" : cur.derisk,
    forecastWindow: n("WINDOW", cur.forecastWindow),
    horizon: n("HORIZON", cur.horizon),
    execWindow: n("EXEC_WINDOW", cur.execWindow),
    maxPriceAge: Number(cur.maxPriceAge),
    resolveGrace: n("RESOLVE_GRACE", cur.resolveGrace),
    minStake: cur.minStake,
    minTotalStake: cur.minTotalStake,
    influenceCap: process.env.INFLUENCE_CAP ? ethers.parseUnits(process.env.INFLUENCE_CAP, 8) : cur.influenceCap,
    fastLaneHbar: cur.fastLaneHbar,
    fastLaneStable: cur.fastLaneStable,
  };
  const tx = await market.setPolicy(next, { gasLimit: GAS.admin });
  await tx.wait();
  console.log("policy set", hashscanTx(tx.hash));
  console.log(
    `θ=${next.thresholdBps / 100}% full size at ${next.fullSizeBps / 100}% newcomers ≤${next.newcomerShareBps / 100}% maxDD=${next.maxDrawdownBps / 100}% horizon=${next.horizon}s window=${next.forecastWindow}s minForecasters=${next.minForecasters} influenceCap=${Number(next.influenceCap) / 1e8} HBAR`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
