import { Contract, JsonRpcProvider, type InterfaceAbi } from "ethers";
import { CONFIG } from "./config";

/** Read-only provider (the Hashio JSON-RPC relay; ethers batches the calls). */
export const provider = new JsonRpcProvider(CONFIG.rpc, CONFIG.chainId, { staticNetwork: true, batchMaxCount: 50 });

export const contracts = {
  market: new Contract(CONFIG.market, CONFIG.abi.market as InterfaceAbi, provider),
  registry: new Contract(CONFIG.registry, CONFIG.abi.registry as InterfaceAbi, provider),
  oracle: new Contract(CONFIG.oracle, CONFIG.abi.oracle as InterfaceAbi, provider),
  vault: new Contract(CONFIG.vault, CONFIG.abi.vault as InterfaceAbi, provider),
};

export const State = { None: 0, Open: 1, Approved: 2, Executed: 3, Resolved: 4, Refunded: 5 } as const;
export const STATE_NAME = ["None", "Open", "Approved", "Executed", "Resolved", "Refunded"];

export type Policy = {
  thresholdBps: number;
  maxDrawdownBps: number;
  kBps: number;
  minForecasters: number;
  maxForecasters: number;
  forecastWindow: number;
  horizon: number;
  execWindow: number;
  minStake: bigint; // tinybars
  minTotalStake: bigint;
  influenceCap: bigint;
};

export type Forecast = { forecaster: string; pBps: number; weightBps: number; claimed: boolean; stake: bigint };

export type Outcome = {
  hbarAfter: bigint;
  stableAfter: bigint;
  startPrice: bigint; // USDC (6 dp) per HBAR
  minPrice: bigint;
  drawdownBps: number;
  withinBudget: boolean;
  hcsSeqFrom: number;
  hcsSeqTo: number;
  scoreSum: bigint; // sum(stake * score), score scaled by 1e8
  scorePool: bigint; // k * A, tinybars
};

export type MarketView = {
  id: number;
  proposer: string;
  sell: boolean; // HBAR -> USDC
  state: number;
  probBps: number;
  closesAt: number;
  executedAt: number;
  actionHash: string;
  maxAmountIn: bigint;
  subsidy: bigint;
  totalStake: bigint;
  weightedP: bigint;
  weightSum: bigint;
  amountIn: bigint;
  amountOut: bigint;
  policy: Policy;
  outcome: Outcome;
  forecasts: Forecast[];
};

const policyOf = (p: any): Policy => ({
  thresholdBps: Number(p.thresholdBps),
  maxDrawdownBps: Number(p.maxDrawdownBps),
  kBps: Number(p.kBps),
  minForecasters: Number(p.minForecasters),
  maxForecasters: Number(p.maxForecasters),
  forecastWindow: Number(p.forecastWindow),
  horizon: Number(p.horizon),
  execWindow: Number(p.execWindow),
  minStake: p.minStake,
  minTotalStake: p.minTotalStake,
  influenceCap: p.influenceCap,
});

export async function loadMarket(id: number): Promise<MarketView> {
  const c = contracts.market;
  const [m, pol, o, fs] = await Promise.all([c.getMarket(id), c.getPolicy(id), c.getOutcome(id), c.getForecasts(id)]);
  return {
    id,
    proposer: m.proposer,
    sell: m.hbarToStable,
    state: Number(m.state),
    probBps: Number(m.probBps),
    closesAt: Number(m.closesAt),
    executedAt: Number(m.executedAt),
    actionHash: m.actionHash,
    maxAmountIn: m.maxAmountIn,
    subsidy: m.subsidy,
    totalStake: m.totalStake,
    weightedP: m.weightedP,
    weightSum: m.weightSum,
    amountIn: m.amountIn,
    amountOut: m.amountOut,
    policy: policyOf(pol),
    outcome: {
      hbarAfter: o.hbarAfter,
      stableAfter: o.stableAfter,
      startPrice: o.startPrice,
      minPrice: o.minPrice,
      drawdownBps: Number(o.drawdownBps),
      withinBudget: o.withinBudget,
      hcsSeqFrom: Number(o.hcsSeqFrom),
      hcsSeqTo: Number(o.hcsSeqTo),
      scoreSum: o.scoreSum,
      scorePool: o.scorePool,
    },
    forecasts: fs.map((f: any) => ({
      forecaster: f.forecaster,
      pBps: Number(f.pBps),
      weightBps: Number(f.weightBps),
      claimed: f.claimed,
      stake: f.stake,
    })),
  };
}

/** Loads new markets and refreshes the ones that can still change; settled ones are reused. */
export async function loadMarkets(prev: MarketView[]): Promise<MarketView[]> {
  const count = Number(await contracts.market.marketCount());
  const known = new Map(prev.map((m) => [m.id, m]));
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  const fresh = await Promise.all(
    ids.map((id) => {
      const m = known.get(id);
      const settled = m && (m.state === State.Refunded || (m.state === State.Resolved && m.forecasts.every((f) => f.claimed)));
      return settled ? m : loadMarket(id);
    }),
  );
  return fresh.sort((a, b) => b.id - a.id);
}

export type VaultView = {
  hbar: bigint; // tinybars
  usdc: bigint; // 6 dp
  policy: Policy;
  oraclePrice: bigint;
  oracleAt: number;
  limits: { maxHbarPerTrade: bigint; maxStablePerTrade: bigint; cooldown: number };
};

export async function loadVault(): Promise<VaultView> {
  const [[hbar, usdc], pol, [price, at], lim] = await Promise.all([
    contracts.vault.balances(),
    contracts.market.currentPolicy(),
    contracts.oracle.latest(),
    contracts.vault.limits(),
  ]);
  return {
    hbar,
    usdc,
    policy: policyOf(pol),
    oraclePrice: price,
    oracleAt: Number(at),
    limits: { maxHbarPerTrade: lim.maxHbarPerTrade, maxStablePerTrade: lim.maxStablePerTrade, cooldown: Number(lim.cooldown) },
  };
}

export type ForecasterStats = { address: string; weightBps: number; resolved: number; meanBrierBps: number };

export async function loadForecasters(addresses: string[]): Promise<ForecasterStats[]> {
  return Promise.all(
    addresses.map(async (a) => {
      const [w, rec] = await Promise.all([contracts.registry.weightOf(a), contracts.registry.records(a)]);
      const n = Number(rec.count);
      return { address: a, weightBps: Number(w), resolved: n, meanBrierBps: n ? Number(rec.brierSum) / n : 0 };
    }),
  );
}
