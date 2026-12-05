import { ethers, network } from "hardhat";
import { GAS, loadVerdict, hashscanTx } from "./hedera";
import { roleWallet } from "../runner/wallets";

/**
 * A human-style bet from the CLI, with exactly the calls the dashboard's Bet
 * button makes (web/src/lib/wallet.ts): simulate, then send with an 18-decimal
 * value. The "guest" wallet is not a house forecaster, so it starts at the
 * newcomer weight; it is topped up from the main account when low.
 *
 * Env: ID (default: the open market), P=60 (percent), STAKE=2 (HBAR), CLAIM=1 to claim instead,
 *      WALLET=guest|whale (whale = the attack-demo bettor, also a fresh address).
 */
async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const [owner] = await ethers.getSigners();
  const who = process.env.WALLET === "whale" ? "whale" : "guest";
  const guest = roleWallet(who, ethers.provider);
  const topUp = Number(process.env.STAKE || "2") + 8;
  const market = (await ethers.getContractAt("VerdictMarketV2", loadVerdict().verdict.market)).connect(guest);

  const bal = await ethers.provider.getBalance(guest.address);
  if (bal < ethers.parseEther(String(topUp))) {
    const tx = await owner.sendTransaction({ to: guest.address, value: ethers.parseEther(String(topUp + 2)), gasLimit: GAS.transfer });
    await tx.wait();
    console.log(`${who} ${guest.address} topped up with ${topUp + 2} HBAR`);
  }

  let id = Number(process.env.ID || 0);
  if (!id) {
    const n = Number(await market.marketCount());
    for (let i = n; i >= 1 && !id; i--) if (Number((await market.getMarket(i)).state) === 1) id = i;
    if (!id) throw new Error("no open market; pass ID=");
  }

  if (process.env.CLAIM) {
    await market.claim.staticCall(id);
    const tx = await market.claim(id, { gasLimit: GAS.claim });
    await tx.wait();
    console.log(`${who} claimed market #${id}`, hashscanTx(tx.hash));
    return;
  }

  const pBps = Math.round(Number(process.env.P || "60") * 100);
  const value = ethers.parseUnits(Number(process.env.STAKE || "2").toFixed(8), 18);
  await market.forecast.staticCall(id, pBps, { value });
  const tx = await market.forecast(id, pBps, { value, gasLimit: 600_000n });
  await tx.wait();
  console.log(`${who} ${guest.address} forecast ${pBps / 100}% on #${id} with ${ethers.formatEther(value)} HBAR`, hashscanTx(tx.hash));
}

main().catch((e) => {
  console.error(e?.shortMessage ?? e);
  process.exitCode = 1;
});
