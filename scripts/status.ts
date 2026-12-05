import { ethers, network } from "hardhat";
import { loadVerdict, fmtHbar, fmtUsdc } from "./hedera";
import { ROLES, roleWallet } from "../runner/wallets";

/** Read-only snapshot: vault, limits, policy, house wallets, recent markets. */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const dep = loadVerdict();
  const [owner] = await ethers.getSigners();
  const vault = await ethers.getContractAt("GuardedVault", dep.vault);
  const market = await ethers.getContractAt("VerdictMarketV2", dep.verdict.market);
  const registry = await ethers.getContractAt("ForecasterRegistryV2", dep.verdict.registry);
  const [h, u] = await vault.balances();
  const lim = await vault.limits();
  const pol = await market.currentPolicy();
  console.log(`vault ${fmtHbar(h)} HBAR + ${fmtUsdc(u)} USDC; agent ${await vault.agent()}`);
  console.log(
    `limits: ${fmtHbar(lim.maxHbarPerTrade)} HBAR / ${fmtUsdc(lim.maxStablePerTrade)} USDC per trade, ` +
      `${fmtHbar(lim.maxHbarPerDay)} HBAR / ${fmtUsdc(lim.maxStablePerDay)} USDC per day, cooldown ${lim.cooldown}s`,
  );
  console.log(
    `policy: θ ${Number(pol.thresholdBps) / 100}%, maxDD ${Number(pol.maxDrawdownBps) / 100}%, horizon ${pol.horizon}s, ` +
      `window ${pol.forecastWindow}s, minForecasters ${pol.minForecasters}, full size at ${Number(pol.fullSizeBps) / 100}%, ` +
      `newcomers ≤${Number(pol.newcomerShareBps) / 100}% of weight, derisk ${pol.derisk}`,
  );
  console.log(`owner ${owner.address}: ${ethers.formatEther(await ethers.provider.getBalance(owner.address))} HBAR`);
  for (const r of ROLES) {
    const w = roleWallet(r);
    const bal = await ethers.provider.getBalance(w.address);
    const newcomer = await registry.isNewcomer(w.address);
    console.log(
      `${r.padEnd(10)} ${w.address} ${ethers.formatEther(bal)} HBAR, weight ${await registry.weightOf(w.address)} bps${newcomer ? " (newcomer)" : ""}`,
    );
  }
  const n = Number(await market.marketCount());
  for (let id = Math.max(1, n - 4); id <= n; id++) {
    const m = await market.getMarket(id);
    const st = ["none", "open", "closed", "resolved", "refunded"][Number(m.state)];
    const dec = Number(m.state) >= 2 && Number(m.state) <= 3 ? (m.approved ? (m.executed ? " approved+executed" : " approved") : " blocked") : "";
    console.log(`#${id} ${st}${dec} ${m.hbarToStable ? "sell" : "buy"} P=${Number(m.probBps) / 100}%`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
