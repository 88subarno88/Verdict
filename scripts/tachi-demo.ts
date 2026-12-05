/**
 * Tachi (EVM on Bitcoin signet): a vault whose agent may trade only what a
 * Verdict market on Hedera approved.
 *
 *   npm run tachi:demo            status: the Tachi key, its EVM address and VTXO balance
 *   STEP=deploy npm run tachi:demo   vHBAR + vUSD tokens, MiniPool, VerdictGatedVault (once)
 *   STEP=demo npm run tachi:demo     allowed trade + rejected ones   (env ID=<Hedera market>)
 *
 * Gas is paid in signet sats from the key's VTXOs (about 5,000 sats for deploy + demo).
 * Rejected actions are sent without simulation, so Tachi mines and records the revert.
 * Writes deployments/tachiSignet.json and deployments/tachi-log.jsonl; each step goes to HCS.
 */
import { ethers } from "ethers";
import fs from "node:fs";
import path from "node:path";
import { artifacts } from "hardhat";
import { EVM_CHAIN_ID } from "@tachibtc/tachi-sdk-ts";
import { VerdictMarketV2__factory } from "../typechain-types";
import { roleWallet } from "../runner/wallets";
import { NotApprovedError, decodeGateError, latestMarket, remainingOf, signVerdict, verdictFromMarket, verdictKey, type VerdictMsg } from "../runner/attest";
import { readEvm, sendEvm, spendable, tachiAccount, TachiRevert, TACHI_RPC } from "../runner/tachi";
import { connectHcs, publish } from "../runner/hcs";
import { appendLog, loadVerdict } from "./hedera";

const FILE = path.join(__dirname, "..", "deployments", "tachiSignet.json");
const E18 = 10n ** 18n;
type Dep = { vHBAR: string; vUSD: string; pool: string; vault: string; agent: string; attester: string; pubKey: string; deployedAt: string; txs: Record<string, string> };

async function iface(name: string) {
  const a = await artifacts.readArtifact(name);
  return { abi: new ethers.Interface(a.abi), bytecode: a.bytecode };
}

async function main() {
  const a = tachiAccount();
  const health = await a.client.getHealth();
  const { total } = await spendable(a);
  console.log(`Tachi ${TACHI_RPC}: ${health.status}, ${health.validators} validator(s)`);
  console.log(`key (x-only pubkey) ${a.pubKey}\nEVM address (msg.sender) ${a.address}\nVTXO balance ${total} sats`);
  const step = process.env.STEP || "status";
  if (step === "status") {
    if (total === 0n) console.log("\nFund it: a ledger transfer of ~10,000 signet sats to the pubkey above (or a vault deposit).");
    return;
  }

  const { verdict } = loadVerdict();
  const hedera = new ethers.JsonRpcProvider(process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api");
  const market = VerdictMarketV2__factory.connect(verdict.market, hedera);
  const Token = await iface("MiniToken");
  const Pool = await iface("MiniPool");
  const Vault = await iface("VerdictGatedVault");
  const attester = roleWallet("attester");
  const dryHcs = !!process.env.DRY;
  const hcs = dryHcs ? null : await connectHcs();
  const say = async (msg: Record<string, unknown>) => {
    if (!hcs) return console.log("   (dry) HCS:", JSON.stringify(msg));
    const seq = await publish(hcs, verdict.topicId, { k: "consumer", chain: "tachi-signet", ...msg });
    appendLog("tachi-log", { seq, ...msg });
  };

  if (step === "deploy") {
    if (fs.existsSync(FILE)) throw new Error(`already deployed (${FILE}); delete it to redeploy`);
    const txs: Record<string, string> = {};
    const deploy = async (name: string, art: { abi: ethers.Interface; bytecode: string }, args: unknown[]) => {
      const r = await sendEvm(a, { initCode: art.bytecode + art.abi.encodeDeploy(args).slice(2) });
      txs[name] = r.hash;
      console.log(`${name}: ${r.receipt.contract_address} (${r.receipt.gas_used} gas) ${r.link}`);
      return ethers.getAddress(r.receipt.contract_address!);
    };
    const call = async (label: string, to: string, data: string) => {
      const r = await sendEvm(a, { to, data });
      txs[label] = r.hash;
      console.log(`${label}: ${r.receipt.gas_used} gas ${r.link}`);
    };
    const priceUsd = Number(await new ethers.Contract(verdict.oracle, ["function price() view returns (uint256)"], hedera).price()) / 1e6;
    const vHBAR = await deploy("vHBAR", Token, ["Verdict test HBAR", "vHBAR", 10_000_000n * E18]);
    const vUSD = await deploy("vUSD", Token, ["Verdict test USD", "vUSD", 10_000_000n * E18]);
    const pool = await deploy("pool", Pool, [vHBAR, vUSD]);
    const vault = await deploy("vault", Vault, [attester.address, a.address, pool]);
    await call("approveHbar", vHBAR, Token.abi.encodeFunctionData("approve", [pool, ethers.MaxUint256]));
    await call("approveUsd", vUSD, Token.abi.encodeFunctionData("approve", [pool, ethers.MaxUint256]));
    // ~$10k a side at the real HBAR price
    await call("addLiquidity", pool, Pool.abi.encodeFunctionData("addLiquidity", [BigInt(Math.round(10_000 / priceUsd)) * E18, 10_000n * E18]));
    // the vault holds ~$100 of each, like the Hedera vault
    await call("fundHbar", vHBAR, Token.abi.encodeFunctionData("transfer", [vault, BigInt(Math.round(100 / priceUsd)) * E18]));
    await call("fundUsd", vUSD, Token.abi.encodeFunctionData("transfer", [vault, 100n * E18]));
    const dep: Dep = { vHBAR, vUSD, pool, vault, agent: a.address, attester: attester.address, pubKey: a.pubKey, deployedAt: new Date().toISOString(), txs };
    fs.writeFileSync(FILE, JSON.stringify({ chainId: Number(EVM_CHAIN_ID), rpc: TACHI_RPC, ...dep }, null, 2) + "\n");
    await say({ step: "deployed", vault, pool, attester: attester.address });
    console.log(`\nwrote ${FILE}`);
    return;
  }

  if (step !== "demo") throw new Error(`unknown STEP ${step}`);
  const dep: Dep = JSON.parse(fs.readFileSync(FILE, "utf8"));
  // an approved market proposed with venue "tachi" (VENUE=tachi npm run propose), within its execution window
  const id = process.env.ID ? BigInt(process.env.ID) : await latestMarket(market, "approved");
  const { v, sell, probBps } = await verdictFromMarket(market, id, { agent: dep.agent, venue: "tachi", topicId: verdict.topicId });
  const sig = await signVerdict(attester, EVM_CHAIN_ID, dep.vault, v);
  await say({ step: "attest", id: Number(id), side: v.side, maxIn: ethers.formatUnits(v.maxAmountIn, 18), exp: Number(v.expiry), vault: dep.vault, P: probBps });
  console.log(`\nHedera market #${id} (P ${probBps / 100}%) -> Verdict: ${sell ? "sell" : "buy"} <= ${ethers.formatUnits(v.maxAmountIn, 18)} ${sell ? "vHBAR" : "vUSD"}`);

  const trade = (vv: VerdictMsg, s: string, amount: bigint) => Vault.abi.encodeFunctionData("trade", [vv, s, sell, amount, 1n]);
  const spentNow = BigInt(Vault.abi.decodeFunctionResult("spent", await readEvm(a, dep.vault, Vault.abi.encodeFunctionData("spent", [verdictKey(v)])))[0]);
  const left = remainingOf(v, sig, EVM_CHAIN_ID, dep.vault, dep.attester, spentNow);

  // 1. allowed
  if (left > 0n) {
    const r = await sendEvm(a, { to: dep.vault, data: trade(v, sig, left) });
    const ev = r.receipt.logs.map((l) => { try { return Vault.abi.parseLog(l); } catch { return null; } }).find((x) => x?.name === "Traded");
    const out = ev ? ethers.formatUnits(ev.args.amountOut, 18) : "?";
    console.log(`1. ALLOWED  trade ${ethers.formatUnits(left, 18)} in -> ${out} out: ${r.link}`);
    await say({ step: "allowed", id: Number(id), amountIn: ethers.formatUnits(left, 18), out, tx: r.hash });
  } else console.log("1. this approval is already fully used on Tachi; showing the rejections only");

  const reject = async (label: string, data: string, idForLog: number | null, note?: string) => {
    let why = "passed?!";
    try {
      await readEvm(a, dep.vault, data);
    } catch (e) {
      why = e instanceof TachiRevert ? decodeGateError(e.data) : (e as Error).message;
    }
    const r = await sendEvm(a, { to: dep.vault, data }, { gasLimit: 200_000n, expectRevert: true });
    console.log(`${label} -> ${why} (status ${r.receipt.status}): ${r.link}${note ? `  (${note})` : ""}`);
    await say({ step: "rejected", id: idForLog, why, tx: r.hash, ...(note ? { note: note.slice(0, 200) } : {}) });
  };

  // 2. the spent approval again
  await reject("2. REJECTED replay of the same approval", trade(v, sig, v.maxAmountIn / 2n || E18), Number(id));
  // 3. a Verdict nobody approved: signed by a key that is not the attester
  const forged = await signVerdict(ethers.Wallet.createRandom(), EVM_CHAIN_ID, dep.vault, { ...v, marketId: v.marketId + 1000n, maxAmountIn: 50n * E18 });
  await reject("3. REJECTED forged Verdict (not the attester's key)", trade({ ...v, marketId: v.marketId + 1000n, maxAmountIn: 50n * E18 }, forged, E18), null);
  // 4. a market the forecasters blocked never gets a signature
  const blocked = await latestMarket(market, "blocked");
  if (blocked) {
    try {
      await verdictFromMarket(market, blocked, { agent: dep.agent });
      console.log(`4. ?! signer signed blocked market #${blocked}`);
    } catch (e) {
      if (!(e instanceof NotApprovedError)) throw e;
      console.log(`4. REJECTED off-chain: ${e.message}`);
      await say({ step: "refused", id: Number(blocked), why: "market blocked; attester will not sign" });
    }
  }
  hcs?.client.close();
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
