import { ethers, network } from "hardhat";
import {
  GAS,
  tinybar,
  usdc,
  loadDeployment,
  saveDeployment,
  hashscanContract,
  hashscanTx,
} from "./hedera";
import { connectHcs, createTopic, publish, hashscanTopic } from "../runner/hcs";

/**
 * Deploys PriceOracle, ForecasterRegistry and VerdictMarket next to the existing
 * GuardedVault, makes the market the vault's agent, creates the HCS audit topic,
 * and records everything under "verdict" in deployments/hederaTestnet.json.
 *
 * The policy (the owner's risk settings) comes from env, with testnet defaults:
 *   VERDICT_THRESHOLD_BPS=7500  VERDICT_MAX_DD_BPS=100 (1%)  VERDICT_HORIZON=3600
 *   VERDICT_WINDOW=180  VERDICT_MIN_FORECASTERS=1 (raise to 2 once the Claude forecasters run)
 * Set FORCE=1 to deploy a fresh set over an existing one.
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const dep = loadDeployment();
  if (dep.verdict && !process.env.FORCE) throw new Error("Verdict already deployed; set FORCE=1 to redeploy");
  const [owner] = await ethers.getSigners();
  const env = (k: string, d: string) => process.env[k] || d;

  const policy = {
    thresholdBps: Number(env("VERDICT_THRESHOLD_BPS", "7500")),
    maxDrawdownBps: Number(env("VERDICT_MAX_DD_BPS", "100")),
    kBps: Number(env("VERDICT_K_BPS", "5000")),
    minForecasters: Number(env("VERDICT_MIN_FORECASTERS", "1")),
    maxForecasters: 10,
    fastLanePerDay: 3,
    forecastWindow: Number(env("VERDICT_WINDOW", "180")),
    horizon: Number(env("VERDICT_HORIZON", "3600")),
    execWindow: 900,
    maxPriceAge: 300,
    minStake: tinybar(1),
    minTotalStake: tinybar(2),
    influenceCap: tinybar(20),
    fastLaneHbar: tinybar(5),
    fastLaneStable: usdc(2),
  };
  const prior = { n0: 5, s0Bps: 1000, cMinBps: 100 };

  const oracle = await (await ethers.getContractFactory("PriceOracle")).deploy(owner.address, { gasLimit: GAS.deploy });
  await oracle.waitForDeployment();
  console.log("PriceOracle", await oracle.getAddress());

  const registry = await (await ethers.getContractFactory("ForecasterRegistry")).deploy(prior, { gasLimit: GAS.deploy });
  await registry.waitForDeployment();
  console.log("ForecasterRegistry", await registry.getAddress());

  const market = await (
    await ethers.getContractFactory("VerdictMarket")
  ).deploy(dep.vault, await oracle.getAddress(), await registry.getAddress(), 10n ** 8n, owner.address, owner.address, policy, {
    gasLimit: GAS.deployMarket,
  });
  await market.waitForDeployment();
  const marketAddr = await market.getAddress();
  console.log("VerdictMarket", marketAddr, hashscanContract(marketAddr));

  const tx1 = await registry.setMarket(marketAddr, true, { gasLimit: GAS.admin });
  await tx1.wait();
  const vault = await ethers.getContractAt("GuardedVault", dep.vault);
  const tx2 = await vault.setAgent(marketAddr, { gasLimit: GAS.admin });
  await tx2.wait();
  console.log("vault agent ->", await vault.agent(), hashscanTx(tx2.hash));

  const hcs = await connectHcs();
  try {
    const topicId = await createTopic(hcs, "Verdict audit trail");
    const seq = await publish(hcs, topicId, {
      k: "deploy",
      market: marketAddr,
      vault: dep.vault,
      oracle: await oracle.getAddress(),
      registry: await registry.getAddress(),
      thetaBps: policy.thresholdBps,
      maxDdBps: policy.maxDrawdownBps,
      horizon: policy.horizon,
    });
    console.log("HCS topic", topicId, hashscanTopic(topicId), "seq", seq);

    saveDeployment({
      ...dep,
      verdict: {
        oracle: await oracle.getAddress(),
        registry: await registry.getAddress(),
        market: marketAddr,
        topicId,
        policy: Object.fromEntries(Object.entries(policy).map(([k, v]) => [k, v.toString()])),
        prior,
        deployedAt: new Date().toISOString(),
        txs: { setMarket: tx1.hash, setAgent: tx2.hash },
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
