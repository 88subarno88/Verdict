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

/** Explicit limits: HTS calls are gas-heavy on Hedera (an HTS approve alone ~700k; a USDC->HBAR swap needs >1.5M). */
export const GAS = { deploy: 3_000_000n, associate: 1_000_000n, swap: 4_000_000n, admin: 300_000n };

const DEPLOY_FILE = path.join(__dirname, "..", "deployments", "hederaTestnet.json");

export function saveDeployment(data: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(DEPLOY_FILE), { recursive: true });
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify(data, null, 2) + "\n");
}

export function loadDeployment(): { vault: string; [k: string]: unknown } {
  if (!fs.existsSync(DEPLOY_FILE)) throw new Error(`No deployment at ${DEPLOY_FILE}; run npm run deploy:testnet first`);
  return JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
}

export const hashscanTx = (hash: string) => `https://hashscan.io/testnet/transaction/${hash}`;
export const hashscanContract = (addr: string) => `https://hashscan.io/testnet/contract/${addr}`;
