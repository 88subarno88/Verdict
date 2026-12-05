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
const legacyMarket = CONFIG.legacy ? new Contract(CONFIG.legacy.market, CONFIG.legacy.abi.market as InterfaceAbi, provider) : null;

/**
 * Display states shared by v1 and v2 markets.
 *   v2: Open -> Approved | Blocked (decided at close) -> Executed -> Resolved (approved or blocked) | Refunded
 *   v1: Open -> Approved -> Executed -> Resolved, or Refunded (blocked, no quorum or expired)
 */
export const State = { None: 0, Open: 1, Approved: 2, Executed: 3, Resolved: 4, Refunded: 5, Blocked: 6 } as const;

export type Policy = {
  thresholdBps: number;
  fullSizeBps: number; // v1: 10000 (size grew linearly up to P = 100%)
  maxDrawdownBps: number;
  kBps: number;
  newcomerShareBps: number; // v1: 10000 (no cap)
  derisk: boolean; // v1: false
  minForecasters: number;
  forecastWindow: number;
  horizon: number;
  execWindow: number;
  minStake: bigint; // tinybars
  minTotalStake: bigint;
  influenceCap: bigint;
};

export type Forecast = {
  forecaster: string;
  pBps: number;
  weightBps: number;
  claimed: boolean;
  stake: bigint;
  counted: bigint; // stake counted towards P (influence cap applied)
  newcomer: boolean;
};

export type Outcome = {
  startPrice: bigint; // USDC (6 dp) per HBAR: v2 at close, v1 at execution
  minPrice: bigint;
  drawdownBps: number; // v2: of the full proposed trade; v1: of the executed trade
  holdDrawdownBps: number | null; // v2 only: had nothing been traded
  withinBudget: boolean;
  hcsSeqFrom: number;
  hcsSeqTo: number;
  scoreSum: bigint; // sum(stake * score), score scaled by 1e8
  countedScoreSum: bigint; // v2
  scorePool: bigint; // v1
};

export type MarketView = {
  version: 1 | 2;
  key: string; // unique across versions, e.g. "v2-3"
  label: string; // "#3" (live) or "v1 #7"
  id: number;
  topicId: string;
  proposer: string;
  sell: boolean; // HBAR -> USDC
  state: number; // display state (State)
  approved: boolean;
  executed: boolean;
  probBps: number;
  closesAt: number;
  executedAt: number;
  measureFrom: number; // start of the horizon: v2 = close, v1 = execution (0 = not started)
  actionHash: string;
  maxAmountIn: bigint;
  subsidy: bigint;
  totalStake: bigint;
  weightedP: bigint; // after the newcomer cap
  weightSum: bigint;
  amountIn: bigint;
  amountOut: bigint;
  policy: Policy;
  outcome: Outcome;
  forecasts: Forecast[];
};

/** P as VerdictMarketV2 computes it: newcomers together hold at most shareBps of the weight. */
export function aggregate(forecasts: Pick<Forecast, "pBps" | "weightBps" | "counted" | "newcomer">[], shareBps: number) {
  let wV = 0n,
    wpV = 0n,
    wN = 0n,
    wpN = 0n;
  for (const f of forecasts) {
    const w = f.counted * BigInt(f.weightBps);
    if (f.newcomer) {
      wN += w;
      wpN += w * BigInt(f.pBps);
    } else {
      wV += w;
      wpV += w * BigInt(f.pBps);
    }
  }
  if (shareBps < 10_000) {
    const maxN = (wV * BigInt(shareBps)) / BigInt(10_000 - shareBps);
    if (wN > maxN) {
      wpN = wN === 0n ? 0n : (wpN * maxN) / wN;
      wN = maxN;
    }
  }
  return { weightedP: wpV + wpN, weightSum: wV + wN };
}

const policyOf = (p: any, v: 1 | 2): Policy => ({
  thresholdBps: Number(p.thresholdBps),
  fullSizeBps: v === 2 ? Number(p.fullSizeBps) : 10_000,
  maxDrawdownBps: Number(p.maxDrawdownBps),
  kBps: Number(p.kBps),
  newcomerShareBps: v === 2 ? Number(p.newcomerShareBps) : 10_000,
  derisk: v === 2 ? Boolean(p.derisk) : false,
  minForecasters: Number(p.minForecasters),
  forecastWindow: Number(p.forecastWindow),
  horizon: Number(p.horizon),
  execWindow: Number(p.execWindow),
  minStake: p.minStake,
  minTotalStake: p.minTotalStake,
  influenceCap: p.influenceCap,
});

async function loadV2(id: number): Promise<MarketView> {
  const c = contracts.market;
  const [m, pol, o, fs] = await Promise.all([c.getMarket(id), c.getPolicy(id), c.getOutcome(id), c.getForecasts(id)]);
  const policy = policyOf(pol, 2);
  const forecasts: Forecast[] = fs.map((f: any) => ({
    forecaster: f.forecaster,
    pBps: Number(f.pBps),
    weightBps: Number(f.weightBps),
    claimed: f.claimed,
    stake: f.stake,
    counted: f.counted,
    newcomer: f.newcomer,
  }));
  const raw = Number(m.state); // 0 None, 1 Open, 2 Closed, 3 Resolved, 4 Refunded
  const state =
    raw === 1 ? State.Open : raw === 2 ? (!m.approved ? State.Blocked : m.executed ? State.Executed : State.Approved) : raw === 3 ? State.Resolved : raw === 4 ? State.Refunded : State.None;
  const agg = aggregate(forecasts, policy.newcomerShareBps);
  return {
    version: 2,
    key: `v2-${id}`,
    label: `#${id}`,
    id,
    topicId: CONFIG.topicId,
    proposer: m.proposer,
    sell: m.hbarToStable,
    state,
    approved: m.approved,
    executed: m.executed,
    probBps: Number(m.probBps),
    closesAt: Number(m.closesAt),
    executedAt: Number(m.executedAt),
    measureFrom: raw >= 2 && raw <= 3 ? Number(m.closesAt) : 0,
    actionHash: m.actionHash,
    maxAmountIn: m.maxAmountIn,
    subsidy: m.subsidy,
    totalStake: m.totalStake,
    ...agg,
    amountIn: m.amountIn,
    amountOut: m.amountOut,
    policy,
    outcome: {
      startPrice: o.startPrice,
      minPrice: o.minPrice,
      drawdownBps: Number(o.drawdownBps),
      holdDrawdownBps: raw === 3 ? Number(o.holdDrawdownBps) : null,
      withinBudget: o.withinBudget,
      hcsSeqFrom: Number(o.hcsSeqFrom),
      hcsSeqTo: Number(o.hcsSeqTo),
      scoreSum: o.scoreSum,
      countedScoreSum: o.countedScoreSum,
      scorePool: 0n,
    },
    forecasts,
  };
}

async function loadV1(id: number): Promise<MarketView> {
  const c = legacyMarket!;
  const [m, pol, o, fs] = await Promise.all([c.getMarket(id), c.getPolicy(id), c.getOutcome(id), c.getForecasts(id)]);
  const raw = Number(m.state); // v1: 1 Open, 2 Approved, 3 Executed, 4 Resolved, 5 Refunded
  return {
    version: 1,
    key: `v1-${id}`,
    label: `v1 #${id}`,
    id,
    topicId: CONFIG.legacy!.topicId,
    proposer: m.proposer,
    sell: m.hbarToStable,
    state: raw,
    approved: raw >= 2 && raw <= 4,
    executed: raw >= 3 && raw <= 4,
    probBps: Number(m.probBps),
    closesAt: Number(m.closesAt),
    executedAt: Number(m.executedAt),
    measureFrom: raw >= 3 && raw <= 4 ? Number(m.executedAt) : 0,
    actionHash: m.actionHash,
    maxAmountIn: m.maxAmountIn,
    subsidy: m.subsidy,
    totalStake: m.totalStake,
    weightedP: m.weightedP,
    weightSum: m.weightSum,
    amountIn: m.amountIn,
    amountOut: m.amountOut,
    policy: policyOf(pol, 1),
    outcome: {
      startPrice: o.startPrice,
      minPrice: o.minPrice,
      drawdownBps: Number(o.drawdownBps),
      holdDrawdownBps: null,
      withinBudget: o.withinBudget,
      hcsSeqFrom: Number(o.hcsSeqFrom),
      hcsSeqTo: Number(o.hcsSeqTo),
      scoreSum: o.scoreSum,
      countedScoreSum: 0n,
      scorePool: o.scorePool,
    },
    forecasts: fs.map((f: any) => ({
      forecaster: f.forecaster,
      pBps: Number(f.pBps),
      weightBps: Number(f.weightBps),
      claimed: f.claimed,
      stake: f.stake,
      counted: f.stake,
      newcomer: false,
    })),
  };
}

const settled = (m: MarketView) =>
  m.state === State.Refunded || (m.state === State.Resolved && m.forecasts.every((f) => f.claimed));

/** Loads new markets (v2, then the v1 history once) and refreshes the ones that can still change. */
export async function loadMarkets(prev: MarketView[]): Promise<MarketView[]> {
  const known = new Map(prev.map((m) => [m.key, m]));
  const count = Number(await contracts.market.marketCount());
  const jobs: Promise<MarketView>[] = [];
  for (let id = 1; id <= count; id++) {
    const m = known.get(`v2-${id}`);
    jobs.push(m && settled(m) ? Promise.resolve(m) : loadV2(id));
  }
  if (legacyMarket) {
    const n1 = prev.some((m) => m.version === 1) ? -1 : Number(await legacyMarket.marketCount());
    if (n1 < 0) for (const m of prev) if (m.version === 1) jobs.push(Promise.resolve(m));
    for (let id = 1; id <= n1; id++) jobs.push(loadV1(id));
  }
  const all = await Promise.all(jobs);
  return all.sort((a, b) => b.closesAt - a.closesAt);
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
    policy: policyOf(pol, 2),
    oraclePrice: price,
    oracleAt: Number(at),
    limits: { maxHbarPerTrade: lim.maxHbarPerTrade, maxStablePerTrade: lim.maxStablePerTrade, cooldown: Number(lim.cooldown) },
  };
}

export type ForecasterStats = { address: string; weightBps: number; resolved: number; meanBrierBps: number; newcomer: boolean };

/** Track records in the live (v2) registry. */
export async function loadForecasters(addresses: string[]): Promise<ForecasterStats[]> {
  return Promise.all(
    addresses.map(async (a) => {
      const [w, rec, nc] = await Promise.all([contracts.registry.weightOf(a), contracts.registry.records(a), contracts.registry.isNewcomer(a)]);
      const n = Number(rec.count);
      return { address: a, weightBps: Number(w), resolved: n, meanBrierBps: n ? Number(rec.brierSum) / n : 0, newcomer: nc };
    }),
  );
}
