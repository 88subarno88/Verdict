import { ethers } from "ethers";
import fs from "node:fs";
import path from "node:path";

/** Hedera entity id 0.0.N -> long-zero EVM address. */
export const idToAddress = (id: string) => {
  const num = BigInt(id.split(".")[2]);
  return ethers.zeroPadValue(ethers.toBeHex(num), 20);
};

/** SaucerSwap testnet (docs.saucerswap.finance/developers/contracts, checked 2026-12-01). */
export const TESTNET = {
  ROUTER_V1: idToAddress("0.0.19264"), // SaucerSwapV1RouterV3
  WHBAR_TOKEN: idToAddress("0.0.15058"), // use the token (not the 0.0.15057 contract) in swap paths
  USDC: idToAddress("0.0.5449"), // testnet USDC, 6 decimals; V1 pool 0.0.2661044
};

/** Inside contracts HBAR is tinybars (8 dp); over JSON-RPC tx.value is weibars (18 dp). */
export const tinybar = (hbar: number | string) => ethers.parseUnits(String(hbar), 8);
export const usdc = (n: number | string) => ethers.parseUnits(String(n), 6);
export const fmtHbar = (tb: bigint) => ethers.formatUnits(tb, 8);
export const fmtUsdc = (u: bigint) => ethers.formatUnits(u, 6);

/**
 * Explicit limits: HTS calls are gas-heavy on Hedera (an HTS approve alone ~700k; a USDC->HBAR swap
 * used 1.64M, an HBAR->USDC swap 0.21M). Hedera bills the gas actually used, so limits can be generous.
 */
export const GAS = {
  deploy: 3_000_000n,
  deployMarket: 6_000_000n,
  associate: 1_000_000n,
  swap: 4_000_000n,
  admin: 300_000n,
  transfer: 1_000_000n, // HBAR to a new EVM address lazily creates a hollow account
  propose: 600_000n,
  forecast: 600_000n,
  close: 400_000n,
  push: 300_000n,
  execute: 4_500_000n, // the vault swap plus the market's own bookkeeping
  resolve: 600_000n, // O(1) in v2: running sums, no loop
  record: 1_500_000n, // recordForecasts: one registry write per forecast
  claim: 400_000n,
};

const DEPLOY_FILE = path.join(__dirname, "..", "deployments", "hederaTestnet.json");

export function saveDeployment(data: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(DEPLOY_FILE), { recursive: true });
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify(data, null, 2) + "\n");
}

export type VerdictDeployment = {
  oracle: string;
  registry: string;
  market: string;
  topicId: string;
  deployedAt: string;
  [k: string]: unknown;
};

export function loadDeployment(): {
  vault: string;
  verdict?: VerdictDeployment;
  verdictV2?: VerdictDeployment;
  [k: string]: unknown;
} {
  if (!fs.existsSync(DEPLOY_FILE)) throw new Error(`No deployment at ${DEPLOY_FILE}; run npm run deploy:testnet first`);
  return JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
}

/**
 * The live Verdict deployment: v2 (VerdictMarketV2 + ForecasterRegistryV2, its own
 * HCS topic and log). v1 (deployed Dec 3, markets #1-#7) is kept as `legacy`,
 * read-only history.
 */
export function loadVerdict(): { vault: string; verdict: VerdictDeployment; legacy?: VerdictDeployment } {
  const dep = loadDeployment();
  if (!dep.verdictV2) throw new Error("No Verdict v2 deployment; run npm run deploy:verdict first");
  return { vault: dep.vault, verdict: dep.verdictV2, legacy: dep.verdict };
}

/** Local mirror of the v2 HCS topic (v1's is deployments/verdict-log.jsonl; market ids restart at 1). */
export const VERDICT_LOG = "verdict2-log";

/** Append one JSON line to deployments/<name>.jsonl (a local mirror of what goes to HCS). */
export function appendLog(name: string, line: Record<string, unknown>) {
  const file = path.join(__dirname, "..", "deployments", `${name}.jsonl`);
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...line }) + "\n");
}

export const hashscanTx = (hash: string) => `https://hashscan.io/testnet/transaction/${hash}`;
export const hashscanContract = (addr: string) => `https://hashscan.io/testnet/contract/${addr}`;
