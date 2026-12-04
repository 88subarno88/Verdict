import raw from "../generated/contracts.json";

/** Addresses, topic and ABIs exported from the repo by `npm run web:export`. */
export const CONFIG = raw as {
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
};

export const links = {
  tx: (h: string) => `${CONFIG.hashscan}/transaction/${h}`,
  contract: (a: string) => `${CONFIG.hashscan}/contract/${a}`,
  account: (a: string) => `${CONFIG.hashscan}/account/${a}`,
  topic: () => `${CONFIG.hashscan}/topic/${CONFIG.topicId}`,
  message: (seq: number) => `${CONFIG.hashscan}/topic/${CONFIG.topicId}/message/${seq}`,
};

/** Display name of an address: a house forecaster's role, else a short address. */
export function nameOf(addr: string, me?: string | null): string {
  const role = Object.entries(CONFIG.house).find(([a]) => a.toLowerCase() === addr.toLowerCase())?.[1];
  if (role) return role[0].toUpperCase() + role.slice(1);
  if (me && me.toLowerCase() === addr.toLowerCase()) return "You";
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

/** The house forecasters (Quant, Analyst, Contrarian); the demo "whale" is an outsider. */
export const isHouse = (addr: string) =>
  Object.entries(CONFIG.house).some(([a, role]) => role !== "whale" && a.toLowerCase() === addr.toLowerCase());
