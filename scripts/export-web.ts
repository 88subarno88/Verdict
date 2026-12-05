/**
 * Writes web/src/generated/contracts.json: addresses, the HCS topic, the ABIs
 * the dashboard reads, and the public addresses of the house forecasters (so the
 * page can name them). No secrets: the private key is only used here to derive
 * the house wallets' addresses, and only the addresses are written.
 *
 * Run after `hardhat compile`: npm run web:export
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { loadVerdict } from "./hedera";
import { ROLES, roleWallet } from "../runner/wallets";

const ROOT = path.join(__dirname, "..");
const abi = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "contracts", `${name}.sol`, `${name}.json`), "utf8")).abi;

const dep = loadVerdict();
const house: Record<string, string> = {};
for (const r of ROLES) house[roleWallet(r).address] = r;
house[roleWallet("guest").address] = "guest"; // the team's own test bettor: labelled as such, never as a human

// cross-chain consumers, once their live demos have run (files written by the demo scripts)
const readJson = (f: string) => {
  const file = path.join(ROOT, "deployments", f);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
};
const uni = readJson("unichainSepolia.json");
const tachi = readJson("tachiSignet.json");
const logLines = (f: string) => {
  const file = path.join(ROOT, "deployments", f);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};

const v1abi = (name: string) => JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "abi", `${name}V1.json`), "utf8"));
const lg = dep.legacy;

const out = {
  chainId: 296,
  rpc: "https://testnet.hashio.io/api",
  mirror: "https://testnet.mirrornode.hedera.com",
  hashscan: "https://hashscan.io/testnet",
  topicId: dep.verdict.topicId,
  vault: dep.vault,
  market: dep.verdict.market,
  registry: dep.verdict.registry,
  oracle: dep.verdict.oracle,
  owner: (dep as Record<string, unknown>).owner ?? null,
  house,
  abi: {
    market: abi("VerdictMarketV2"),
    registry: abi("ForecasterRegistryV2"),
    oracle: abi("PriceOracle"),
    vault: abi("GuardedVault"),
  },
  crossChain: {
    unichain: uni ? { hook: uni.hook, explorer: "https://sepolia.uniscan.xyz", runs: logLines("uniswap-log.jsonl").slice(-12) } : null,
    tachi: tachi ? { vault: tachi.vault, explorer: "https://signet.tachibtcscan.com", runs: logLines("tachi-log.jsonl").slice(-12) } : null,
  },
  // v1 (Dec 3-5, markets #1-#7): read-only history, shown as "v1 #n"
  legacy: lg
    ? {
        market: lg.market,
        registry: lg.registry,
        topicId: lg.topicId,
        abi: { market: v1abi("VerdictMarket"), registry: v1abi("ForecasterRegistry") },
      }
    : null,
};

const file = path.join(ROOT, "web", "src", "generated", "contracts.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log(`wrote ${path.relative(ROOT, file)} (market ${out.market}, topic ${out.topicId}, ${ROLES.length} house wallets)`);
