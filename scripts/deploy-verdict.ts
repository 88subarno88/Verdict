import { ethers, network } from "hardhat";
import { GAS, tinybar, usdc, loadDeployment, saveDeployment, hashscanContract, hashscanTx } from "./hedera";
import { connectHcs, createTopic, publish, hashscanTopic } from "../runner/hcs";
import { roleWallet } from "../runner/wallets";

/**
 * Deploys Verdict v2 (ForecasterRegistryV2 + VerdictMarketV2) next to the existing
 * GuardedVault and PriceOracle, makes the v2 market the vault's agent, marks the
 * house forecasters as known agents (not newcomers), creates a fresh HCS audit
 * topic (v2 market ids restart at 1), and records everything under "verdictV2"
 * in deployments/hederaTestnet.json. v1 stays under "verdict" as history.
 *
 * Policy from env, with testnet defaults:
 *   VERDICT_THRESHOLD_BPS=7500 VERDICT_FULL_SIZE_BPS=9500 VERDICT_MAX_DD_BPS=100 (1%)
 *   VERDICT_HORIZON=3600 VERDICT_WINDOW=180 VERDICT_MIN_FORECASTERS=2 VERDICT_NEWCOMER_SHARE_BPS=1500
 * Set FORCE=1 to deploy a fresh v2 over an existing one.
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const dep = loadDeployment();
  if (!dep.verdict) throw new Error("expects the v1 deployment (vault agent + oracle) to exist");
  if (dep.verdictV2 && !process.env.FORCE) throw new Error("Verdict v2 already deployed; set FORCE=1 to redeploy");
  const [owner] = await ethers.getSigners();
  const env = (k: string, d: string) => process.env[k] || d;

  const policy = {
    thresholdBps: Number(env("VERDICT_THRESHOLD_BPS", "7500")),
    fullSizeBps: Number(env("VERDICT_FULL_SIZE_BPS", "9500")),
    maxDrawdownBps: Number(env("VERDICT_MAX_DD_BPS", "100")),
    kBps: Number(env("VERDICT_K_BPS", "5000")),
    newcomerShareBps: Number(env("VERDICT_NEWCOMER_SHARE_BPS", "1500")),
    minForecasters: Number(env("VERDICT_MIN_FORECASTERS", "2")),
    fastLanePerDay: 3,
    derisk: env("VERDICT_DERISK", "1") === "1",
    forecastWindow: Number(env("VERDICT_WINDOW", "180")),
    horizon: Number(env("VERDICT_HORIZON", "3600")),
    execWindow: 900,
    maxPriceAge: 300,
    resolveGrace: 86_400,
    minStake: tinybar(1),
    minTotalStake: tinybar(2),
    influenceCap: tinybar(10),
    fastLaneHbar: tinybar(5),
    fastLaneStable: usdc(2),
  };
  const prior = { s0Bps: 5000, cMinBps: 100, kappa: 4, priorStake: tinybar(50), veteranStake: tinybar(30) };
  const oracleAddr = dep.verdict.oracle; // reused: same reporter, same price trail

  const registry = await (await ethers.getContractFactory("ForecasterRegistryV2")).deploy(prior, { gasLimit: GAS.deploy });
  await registry.waitForDeployment();
  const registryAddr = await registry.getAddress();
  console.log("ForecasterRegistryV2", registryAddr);

  const market = await (
    await ethers.getContractFactory("VerdictMarketV2")
  ).deploy(dep.vault, oracleAddr, registryAddr, 10n ** 8n, owner.address, owner.address, policy, { gasLimit: GAS.deployMarket });
  await market.waitForDeployment();
  const marketAddr = await market.getAddress();
  console.log("VerdictMarketV2", marketAddr, hashscanContract(marketAddr));

  const txs: Record<string, string> = {};
  txs.setMarket = (await (await registry.setMarket(marketAddr, true, { gasLimit: GAS.admin })).wait())!.hash;
  for (const role of ["quant", "analyst", "contrarian"] as const) {
    const tx = await registry.setTrusted(roleWallet(role).address, true, { gasLimit: GAS.admin });
    await tx.wait();
    txs[`trust_${role}`] = tx.hash;
  }
  const vault = await ethers.getContractAt("GuardedVault", dep.vault);
  const setAgent = await vault.setAgent(marketAddr, { gasLimit: GAS.admin });
  await setAgent.wait();
  txs.setAgent = setAgent.hash;
  console.log("vault agent ->", await vault.agent(), hashscanTx(setAgent.hash));

  const hcs = await connectHcs();
  try {
    const topicId = await createTopic(hcs, "Verdict v2 audit trail");
    const seq = await publish(hcs, topicId, {
      k: "deploy",
      v: 2,
      market: marketAddr,
      vault: dep.vault,
      oracle: oracleAddr,
      registry: registryAddr,
      thetaBps: policy.thresholdBps,
      maxDdBps: policy.maxDrawdownBps,
      horizon: policy.horizon,
      v1: { market: dep.verdict.market, topic: dep.verdict.topicId },
    });
    console.log("HCS topic", topicId, hashscanTopic(topicId), "seq", seq);

    saveDeployment({
      ...dep,
      verdictV2: {
        oracle: oracleAddr,
        registry: registryAddr,
        market: marketAddr,
        topicId,
        policy: Object.fromEntries(Object.entries(policy).map(([k, v]) => [k, v.toString()])),
        prior: Object.fromEntries(Object.entries(prior).map(([k, v]) => [k, v.toString()])),
        deployedAt: new Date().toISOString(),
        txs,
      },
    });
  } finally {
    hcs.client.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
