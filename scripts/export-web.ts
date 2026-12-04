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
    market: abi("VerdictMarket"),
    registry: abi("ForecasterRegistry"),
    oracle: abi("PriceOracle"),
    vault: abi("GuardedVault"),
  },
};

const file = path.join(ROOT, "web", "src", "generated", "contracts.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log(`wrote ${path.relative(ROOT, file)} (market ${out.market}, topic ${out.topicId}, ${ROLES.length} house wallets)`);
