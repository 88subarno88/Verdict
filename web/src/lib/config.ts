import raw from "../generated/contracts.json";

export type CrossRun = { step?: string; id?: number | null; why?: string; tx?: string | null; amountIn?: string; at?: string; note?: string };

/** Addresses, topics and ABIs exported from the repo by `npm run web:export`. */
export const CONFIG = raw as unknown as {
  chainId: number;
  rpc: string;
  mirror: string;
  hashscan: string;
  topicId: string;
  vault: string;
  market: string;
  registry: string;
  oracle: string;
  owner: string | null;
  house: Record<string, string>;
  abi: { market: unknown[]; registry: unknown[]; oracle: unknown[]; vault: unknown[] };
  crossChain?: {
    unichain: { hook: string; explorer: string; runs: CrossRun[] } | null;
    tachi: { vault: string; explorer: string; runs: CrossRun[] } | null;
  };
  /** v1 deployment (markets #1-#7, Dec 3-5): read-only history */
  legacy: { market: string; registry: string; topicId: string; abi: { market: unknown[]; registry: unknown[] } } | null;
};

export const links = {
  tx: (h: string) => `${CONFIG.hashscan}/transaction/${h}`,
  contract: (a: string) => `${CONFIG.hashscan}/contract/${a}`,
  account: (a: string) => `${CONFIG.hashscan}/account/${a}`,
  topic: (topicId = CONFIG.topicId) => `${CONFIG.hashscan}/topic/${topicId}`,
  message: (seq: number, topicId = CONFIG.topicId) => `${CONFIG.hashscan}/topic/${topicId}/message/${seq}`,
};

const roleOf = (addr: string) => Object.entries(CONFIG.house).find(([a]) => a.toLowerCase() === addr.toLowerCase())?.[1];

/** Display name of an address: a house forecaster's role, else a short address. */
export function nameOf(addr: string, me?: string | null): string {
  const role = roleOf(addr);
  if (me && me.toLowerCase() === addr.toLowerCase()) return "You";
  if (role === "guest") return "Team test wallet";
  if (role) return role[0].toUpperCase() + role.slice(1);
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

/** The house forecasters (Quant, Analyst, Contrarian); the demo "whale" and the test wallet are outsiders. */
export const isHouse = (addr: string) => {
  const r = roleOf(addr);
  return !!r && r !== "whale" && r !== "guest";
};
