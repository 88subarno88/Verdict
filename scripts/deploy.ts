import { ethers, network } from "hardhat";
import { TESTNET, GAS, tinybar, usdc, saveDeployment, hashscanContract, hashscanTx, fmtHbar } from "./hedera";

/**
 * Deploys GuardedVault to Hedera testnet, associates testnet USDC with it,
 * funds it with HBAR, and records the addresses in deployments/hederaTestnet.json.
 *
 * Env: HEDERA_PRIVATE_KEY (ECDSA, from portal.hedera.com), optional AGENT_ADDRESS,
 *      FUND_HBAR (default 300).
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const [deployer] = await ethers.getSigners();
  const agent = process.env.AGENT_ADDRESS || deployer.address;
  const fund = process.env.FUND_HBAR || "300";

  console.log("deployer", deployer.address, "balance", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "HBAR");

  const limits = {
    maxHbarPerTrade: tinybar(50),
    maxStablePerTrade: usdc(25),
    maxHbarPerDay: tinybar(150),
    maxStablePerDay: usdc(75),
    cooldown: 300,
    maxSlippageBps: 100,
  };

  const Vault = await ethers.getContractFactory("GuardedVault");
  const vault = await Vault.deploy(TESTNET.ROUTER_V1, TESTNET.WHBAR_TOKEN, TESTNET.USDC, agent, limits, {
    gasLimit: GAS.deploy,
  });
  await vault.waitForDeployment();
  const addr = await vault.getAddress();
  console.log("GuardedVault", addr, hashscanContract(addr));

  const assoc = await vault.associateStable({ gasLimit: GAS.associate });
  await assoc.wait();
  console.log("associated USDC", hashscanTx(assoc.hash));

  // JSON-RPC value is 18-decimal "weibars"; the relay converts to tinybars.
  const fundTx = await deployer.sendTransaction({ to: addr, value: ethers.parseEther(fund), gasLimit: GAS.admin });
  await fundTx.wait();
  const [h] = await vault.balances();
  console.log("funded vault:", fmtHbar(h), "HBAR", hashscanTx(fundTx.hash));

  saveDeployment({
    network: "hederaTestnet",
    chainId: 296,
    vault: addr,
    agent,
    owner: deployer.address,
    router: TESTNET.ROUTER_V1,
    whbarToken: TESTNET.WHBAR_TOKEN,
    usdc: TESTNET.USDC,
    limits: Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, v.toString()])),
    deployedAt: new Date().toISOString(),
    txs: { associate: assoc.hash, fund: fundTx.hash },
  });
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
