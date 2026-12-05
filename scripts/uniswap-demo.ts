/**
 * Uniswap v4 on Unichain Sepolia: the same Verdict that gated a trade on Hedera
 * now gates a swap in a v4 pool through VerdictHook.
 *
 *   npx hardhat run scripts/uniswap-demo.ts --network unichainSepolia
 *   (npm run uniswap:demo)    env: ID=<Hedera market id> (default: latest approved), SETUP_ONLY=1
 *
 * Setup, once (saved to deployments/unichainSepolia.json):
 *   two test tokens (vHBAR, vUSD), HookDeployer, VerdictHook at a mined CREATE2
 *   address with only the beforeSwap flag, and a vHBAR/vUSD pool on Uniswap's
 *   own PoolManager, seeded through Uniswap's PoolModifyLiquidityTest.
 * Demo, each run:
 *   1. allowed  : the attester signs the Verdict of an approved Hedera market; the agent swaps that size.
 *   2. rejected : the same approval again (already spent) -> OverBudget.
 *   3. rejected : a swap without a Verdict -> NoVerdict. The signer also refuses a
 *                 blocked (refunded) Hedera market, so such a swap can never get one.
 * Rejected swaps are sent anyway (fixed gas limit) so the revert is on-chain.
 * Each step goes to the HCS audit topic and deployments/uniswap-log.jsonl.
 */
import { ethers, network } from "hardhat";
import fs from "node:fs";
import path from "node:path";
import { VerdictMarketV2__factory } from "../typechain-types";
import { roleWallet } from "../runner/wallets";
import { NotApprovedError, decodeGateError, hookData, latestMarket, remainingOf, revertData, signVerdict, verdictFromMarket, verdictKey } from "../runner/attest";
import { MAX_SQRT_PRICE, MIN_SQRT_PRICE, NO_CLAIMS, mineHookSalt, sortTokens, sqrtPriceX96 } from "../runner/v4";
import { connectHcs, publish } from "../runner/hcs";
import { appendLog, loadVerdict } from "./hedera";

// Official Uniswap v4 deployments on Unichain Sepolia (developers.uniswap.org/docs/protocols/v4/deployments, checked 2026-12-04)
const V4 = {
  poolManager: "0x00b036b58a818b1bc34d502d3fe730db729e62ac",
  poolSwapTest: "0x9140a78c1a137c7ff1c151ec8231272af78a99a4",
  poolModifyLiquidityTest: "0x5fa728c0a5cfd51bee4b060773f50554c0c8a7ab",
};
const EXPLORER = "https://sepolia.uniscan.xyz";
// a local fork (npx hardhat node --fork https://sepolia.unichain.org) rehearses with its own file
const LIVE = network.name === "unichainSepolia";
const FILE = path.join(__dirname, "..", "deployments", LIVE ? "unichainSepolia.json" : `unichainSepolia-${network.name}.json`);
const E18 = 10n ** 18n;
const MODIFY = "modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)";

type Dep = { vHBAR: string; vUSD: string; hookDeployer: string; hook: string; salt: string; key: { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string }; attester: string; deployedAt: string };

const txUrl = (h: string) => `${EXPLORER}/tx/${h}`;
const isqrt = (n: bigint) => {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) [x, y] = [y, (y + n / y) / 2n];
  return x;
};

async function setup(me: string, priceUsd: number): Promise<Dep> {
  if (fs.existsSync(FILE)) return JSON.parse(fs.readFileSync(FILE, "utf8"));
  for (const [k, a] of Object.entries(V4)) {
    if ((await ethers.provider.getCode(a)) === "0x") throw new Error(`no ${k} at ${a} on ${network.name}`);
  }
  const attester = roleWallet("attester").address;
  const Token = await ethers.getContractFactory("MiniToken");
  const vHBAR = await (await Token.deploy("Verdict test HBAR", "vHBAR", 10_000_000n * E18)).waitForDeployment();
  const vUSD = await (await Token.deploy("Verdict test USD", "vUSD", 10_000_000n * E18)).waitForDeployment();
  console.log("tokens", await vHBAR.getAddress(), await vUSD.getAddress());

  const deployer = await (await (await ethers.getContractFactory("HookDeployer")).deploy()).waitForDeployment();
  const Hook = await ethers.getContractFactory("VerdictHook");
  // owner = me (the hook is created through CREATE2); only Uniswap's PoolSwapTest may route swaps
  const initCode = (await Hook.getDeployTransaction(V4.poolManager, attester, await vHBAR.getAddress(), me, V4.poolSwapTest)).data;
  const { salt, address: hook } = mineHookSalt(await deployer.getAddress(), initCode);
  await (await deployer.deploy(salt, initCode)).wait();
  console.log("VerdictHook", hook, "salt", salt);

  const [c0, c1] = sortTokens(await vHBAR.getAddress(), await vUSD.getAddress());
  const riskIs0 = c0 === (await vHBAR.getAddress());
  const key = { currency0: c0, currency1: c1, fee: 3000, tickSpacing: 60, hooks: hook };
  const pm = await ethers.getContractAt("PoolManager", V4.poolManager);
  // price = currency1 per currency0, at the real HBAR price
  await (await pm.initialize(key, sqrtPriceX96(riskIs0 ? priceUsd : 1 / priceUsd))).wait();

  // ~$10k a side, full range
  const hbarAmt = BigInt(Math.round(10_000 / priceUsd)) * E18;
  const usdAmt = 10_000n * E18;
  const liq = await ethers.getContractAt("PoolModifyLiquidityTest", V4.poolModifyLiquidityTest);
  for (const t of [vHBAR, vUSD]) {
    await (await t.approve(V4.poolModifyLiquidityTest, ethers.MaxUint256)).wait();
    await (await t.approve(V4.poolSwapTest, ethers.MaxUint256)).wait();
  }
  const L = isqrt(hbarAmt * usdAmt);
  await (await liq[MODIFY](key, { tickLower: -887220, tickUpper: 887220, liquidityDelta: L, salt: ethers.ZeroHash }, "0x")).wait();
  console.log("pool initialised and seeded, L =", L.toString());

  const dep: Dep = { vHBAR: await vHBAR.getAddress(), vUSD: await vUSD.getAddress(), hookDeployer: await deployer.getAddress(), hook, salt, key, attester, deployedAt: new Date().toISOString() };
  fs.writeFileSync(FILE, JSON.stringify({ chainId: Number((await ethers.provider.getNetwork()).chainId), ...V4, ...dep }, null, 2) + "\n");
  return dep;
}

/**
 * Send a transaction that is expected to revert, with a fixed gas limit (no
 * estimate), so the rejection is mined and visible on the explorer. Returns its
 * hash; null on a local Hardhat node, which refuses to mine reverting calls.
 */
async function mineRevert(send: () => Promise<{ hash: string; wait: () => Promise<unknown> }>): Promise<string | null> {
  let tx;
  try {
    tx = await send();
  } catch {
    return null;
  }
  await tx.wait().catch(() => undefined);
  return tx.hash;
}

async function main() {
  if (!LIVE && network.name !== "localhost") throw new Error("run with --network unichainSepolia (or localhost on a fork)");
  const dry = !LIVE || !!process.env.DRY; // no HCS messages when rehearsing
  const [me] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(me.address);
  console.log(`agent ${me.address}: ${ethers.formatEther(bal)} ETH on Unichain Sepolia`);
  if (bal === 0n) throw new Error(`fund ${me.address} with Unichain Sepolia ETH first`);

  const hedera = new ethers.JsonRpcProvider(process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api");
  const { verdict } = loadVerdict();
  const market = VerdictMarketV2__factory.connect(verdict.market, hedera);
  const oracle = new ethers.Contract(verdict.oracle, ["function price() view returns (uint256)"], hedera);
  const priceUsd = Number(await oracle.price().catch(() => 47_000n)) / 1e6;

  const dep = await setup(me.address, priceUsd);
  if (process.env.SETUP_ONLY) return;

  // which Hedera market to carry over (default: the newest approved one)
  // which Hedera market to carry over: an approved one proposed with venue "unichain"
  // (SIDE=buy|sell AMOUNT=.. VENUE=unichain npm run propose), within its execution window
  const id = process.env.ID ? BigInt(process.env.ID) : await latestMarket(market, "approved");
  const blocked = await latestMarket(market, "blocked");

  const attester = roleWallet("attester");
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const { v, sell, probBps } = await verdictFromMarket(market, id, { agent: me.address, venue: "unichain", topicId: verdict.topicId });
  const sig = await signVerdict(attester, chainId, dep.hook, v);
  const data = hookData(v, sig);
  const riskIs0 = dep.key.currency0 === dep.vHBAR;
  const zeroForOne = sell === riskIs0; // paying in vHBAR = sell
  const swapRouter = await ethers.getContractAt("PoolSwapTest", V4.poolSwapTest);
  const hook = await ethers.getContractAt("VerdictHook", dep.hook);
  const swap = (amount: bigint, hd: string, opts: { gasLimit?: bigint } = {}) =>
    swapRouter.swap(dep.key, { zeroForOne, amountSpecified: -amount, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE + 1n : MAX_SQRT_PRICE - 1n }, NO_CLAIMS, hd, opts);

  const hcs = dry ? null : await connectHcs();
  const say = async (msg: Record<string, unknown>) => {
    if (!hcs) return console.log("   (dry) HCS:", JSON.stringify(msg));
    const seq = await publish(hcs, verdict.topicId, { k: "consumer", chain: "unichain-sepolia", ...msg });
    appendLog("uniswap-log", { seq, ...msg });
    return seq;
  };
  await say({ step: "attest", id: Number(id), side: v.side, maxIn: ethers.formatUnits(v.maxAmountIn, 18), exp: Number(v.expiry), hook: dep.hook, P: probBps });
  console.log(`\nHedera market #${id} (P ${probBps / 100}%) -> Verdict: ${sell ? "sell" : "buy"} <= ${ethers.formatUnits(v.maxAmountIn, 18)} ${sell ? "vHBAR" : "vUSD"}`);

  // 1. allowed (or what is left of it)
  const left = remainingOf(v, sig, chainId, dep.hook, dep.attester, await hook.spent(verdictKey(v)));
  if (left > 0n) {
    const r = await (await swap(left, data)).wait();
    console.log(`1. ALLOWED  swap of ${ethers.formatUnits(left, 18)}: ${txUrl(r!.hash)}`);
    await say({ step: "allowed", id: Number(id), amountIn: ethers.formatUnits(left, 18), tx: r!.hash });
  } else console.log("1. this approval is already fully used on Unichain; showing the rejections only");

  // 2. replay of the spent approval
  const extra = v.maxAmountIn / 2n || E18;
  const why2 = await swap(extra, data).then(() => "passed?!", (e) => decodeGateError(revertData(e)));
  const h2 = await mineRevert(() => swap(extra, data, { gasLimit: 400_000n }));
  console.log(`2. REJECTED replay of the same approval -> ${why2}: ${h2 ? txUrl(h2) : "(not mined locally)"}`);
  await say({ step: "rejected", id: Number(id), why: why2, tx: h2 });

  // 3. a blocked market gets no Verdict; a swap without one is refused
  let refusal = "no blocked market yet";
  if (blocked) {
    try {
      await verdictFromMarket(market, blocked, { agent: me.address });
    } catch (e) {
      if (e instanceof NotApprovedError) refusal = `signer refused market #${blocked}: ${e.message}`;
      else throw e;
    }
  }
  const why3 = await swap(E18, "0x").then(() => "passed?!", (e) => decodeGateError(revertData(e)));
  const h3 = await mineRevert(() => swap(E18, "0x", { gasLimit: 400_000n }));
  console.log(`3. REJECTED swap with no Verdict -> ${why3}: ${h3 ? txUrl(h3) : "(not mined locally)"}  (${refusal})`);
  await say({ step: "rejected", id: blocked ? Number(blocked) : null, why: why3, tx: h3, note: refusal.slice(0, 200) });
  hcs?.client.close();
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
