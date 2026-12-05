/**
 * verdictPlugin(): a Hedera Agent Kit v4 plugin that puts an agent's trade to a
 * Verdict market instead of executing it.
 *
 * Tools:
 *   verdict_get_policy     (query)        the owner's policy, the vault and the oracle price
 *   verdict_propose_trade  (transaction)  propose(side, max size, keccak(reason)) + the readable
 *                                          proposal on HCS, in the exact format the keeper verifies
 *   verdict_get_market     (query)        a market's forecasts, P, decision and outcome
 *   verdict_forecast       (transaction)  stake HBAR on P(vault stays within budget) for a market
 *
 * Writes use the agent's own Hiero `Client` (ContractExecuteTransaction and
 * TopicMessageSubmitTransaction), so they run in AgentMode.AUTONOMOUS, signed by
 * the client's operator. Reads use the public JSON-RPC relay and mirror node.
 * Proposing needs an account that the market owner made an operator
 * (`setOperator`) and that may submit to the audit topic; forecasting is open to
 * anyone. The agent can never trade the vault directly: only an approved market can.
 */
import {
  AccountId,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  HbarUnit,
  TopicMessageSubmitTransaction,
  type Client,
} from "@hiero-ledger/sdk";
import type { Context, Plugin, Tool } from "@hashgraph/hedera-agent-kit";
import { AgentMode } from "@hashgraph/hedera-agent-kit";
import { ethers } from "ethers";
import { z } from "zod";
import { actionHashOf, type Proposal } from "../runner/proposals";

const MARKET_ABI = [
  "function propose(bool hbarToStable, uint256 maxAmountIn, bytes32 actionHash) payable returns (uint256)",
  "function forecast(uint256 id, uint16 pBps) payable",
  "function marketCount() view returns (uint256)",
  "function currentPolicy() view returns (tuple(uint16 thresholdBps, uint16 fullSizeBps, uint16 maxDrawdownBps, uint16 kBps, uint16 newcomerShareBps, uint8 minForecasters, uint8 fastLanePerDay, bool derisk, uint32 forecastWindow, uint32 horizon, uint32 execWindow, uint32 maxPriceAge, uint32 resolveGrace, uint256 minStake, uint256 minTotalStake, uint256 influenceCap, uint256 fastLaneHbar, uint256 fastLaneStable))",
  "function getMarket(uint256 id) view returns (tuple(address proposer, bool hbarToStable, uint8 state, bool approved, bool executed, uint16 probBps, uint64 closesAt, uint64 executedAt, bytes32 actionHash, uint256 maxAmountIn, uint256 subsidy, uint256 totalStake, uint256 amountIn, uint256 amountOut))",
  "function getOutcome(uint256 id) view returns (tuple(uint256 startPrice, uint256 hbarBefore, uint256 stableBefore, uint256 hbarIfFull, uint256 stableIfFull, uint256 minPrice, uint16 drawdownBps, uint16 holdDrawdownBps, bool withinBudget, bool subsidyClaimed, uint64 hcsSeqFrom, uint64 hcsSeqTo, uint256 scoreSum, uint256 countedScoreSum))",
  "function getForecasts(uint256 id) view returns (tuple(address forecaster, uint16 pBps, uint16 weightBps, bool newcomer, bool claimed, bool recorded, uint256 stake, uint256 counted)[])",
  "function probability(uint256 id) view returns (uint256)",
];
const VAULT_ABI = ["function balances() view returns (uint256 hbar, uint256 stable)"];
const ORACLE_ABI = ["function latest() view returns (uint256 price, uint64 updatedAt)"];
const STATES = ["none", "open", "closed", "resolved", "refunded"] as const;

export type VerdictPluginConfig = {
  market: string; // VerdictMarketV2 EVM address
  vault: string; // GuardedVault EVM address
  oracle: string; // PriceOracle EVM address
  topicId: string; // HCS audit topic
  rpc?: string;
  mirror?: string;
  hashscan?: string;
  /** recorded as the proposal's author ("by"); default "agent-kit" */
  by?: string;
  /** HBAR paid to accurate forecasters, per proposal; default 1 */
  subsidyHbar?: number;
};

const bps = (x: number | bigint) => `${(Number(x) / 100).toFixed(2)}%`;
const json = (raw: unknown, humanMessage: string) => ({ raw: { status: "SUCCESS", ...(raw as object) }, humanMessage });
const fail = (e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  return { raw: { status: "ERROR", error: msg }, humanMessage: `Verdict: ${msg}` };
};

export function verdictPlugin(cfg: VerdictPluginConfig): Plugin {
  const rpc = cfg.rpc || "https://testnet.hashio.io/api";
  const mirror = cfg.mirror || "https://testnet.mirrornode.hedera.com";
  const hashscan = cfg.hashscan || "https://hashscan.io/testnet";
  const provider = new ethers.JsonRpcProvider(rpc, 296, { staticNetwork: true });
  const market = new ethers.Contract(cfg.market, MARKET_ABI, provider);
  const vault = new ethers.Contract(cfg.vault, VAULT_ABI, provider);
  const oracle = new ethers.Contract(cfg.oracle, ORACLE_ABI, provider);
  const iface = new ethers.Interface(MARKET_ABI);
  let contractId: ContractId | null = null;

  /** The market's Hedera contract id (0.0.N), from the mirror node. */
  const marketId = async () => {
    if (contractId) return contractId;
    const r = await fetch(`${mirror}/api/v1/contracts/${cfg.market}`);
    if (!r.ok) throw new Error(`mirror node: contract ${cfg.market} not found (${r.status})`);
    contractId = ContractId.fromString((await r.json()).contract_id);
    return contractId;
  };

  const autonomousOnly = (context: Context) => {
    if (context.mode && context.mode !== AgentMode.AUTONOMOUS)
      throw new Error("verdict transaction tools run in AgentMode.AUTONOMOUS only (the proposal and its HCS text must land together)");
  };

  const callMarket = async (client: Client, data: string, gas: number, payableHbar: number) => {
    const tx = new ContractExecuteTransaction()
      .setContractId(await marketId())
      .setGas(gas)
      .setFunctionParameters(ethers.getBytes(data));
    if (payableHbar > 0) tx.setPayableAmount(Hbar.from(payableHbar, HbarUnit.Hbar));
    const resp = await tx.execute(client);
    const record = await resp.getRecord(client); // throws on a revert, with the status
    return { txId: resp.transactionId.toString(), record };
  };

  const getPolicy: Tool = {
    method: "verdict_get_policy",
    name: "Get Verdict policy",
    description:
      "Read the risk policy that every trade of the Verdict-gated vault must pass: the approval bar θ, the loss limit and horizon, " +
      "the quorum, plus the vault's balances and the oracle HBAR price. Call this before proposing a trade.",
    parameters: z.object({}),
    toolType: "query",
    execute: async () => {
      try {
        const [pol, [h, s], [price, at]] = await Promise.all([market.currentPolicy(), vault.balances(), oracle.latest()]);
        const hbar = Number(h) / 1e8;
        const usdc = Number(s) / 1e6;
        const usd = Number(price) / 1e6;
        const exposure = hbar * usd + usdc > 0 ? (hbar * usd) / (hbar * usd + usdc) : 0;
        const raw = {
          thresholdBps: Number(pol.thresholdBps),
          fullSizeBps: Number(pol.fullSizeBps),
          maxDrawdownBps: Number(pol.maxDrawdownBps),
          horizonSec: Number(pol.horizon),
          forecastWindowSec: Number(pol.forecastWindow),
          minForecasters: Number(pol.minForecasters),
          derisk: Boolean(pol.derisk),
          vault: { hbar, usdc, hbarExposure: Number(exposure.toFixed(4)) },
          hbarUsd: usd,
          priceUpdatedAt: Number(at),
        };
        return json(
          raw,
          `Policy: a trade runs only if forecasters give it P > ${bps(pol.thresholdBps)} of keeping the vault within a ${bps(pol.maxDrawdownBps)} loss over ` +
            `${Number(pol.horizon) / 60} min (full size from ${bps(pol.fullSizeBps)}${pol.derisk ? "; sells pass in full" : ""}). ` +
            `Vault: ${hbar.toFixed(2)} HBAR + ${usdc.toFixed(2)} USDC, ${(exposure * 100).toFixed(1)}% in HBAR at $${usd.toFixed(5)}.`,
        );
      } catch (e) {
        return fail(e);
      }
    },
  };

  const proposeTrade: Tool = {
    method: "verdict_propose_trade",
    name: "Propose a trade to the Verdict market",
    description:
      "Ask the Verdict market to approve a vault trade. You do not trade directly: forecasters stake on whether the vault, with this trade done, " +
      "stays within the owner's loss limit, and the trade runs only if they are confident enough, sized by that confidence. " +
      "side 'buy' spends up to `amount` USDC on HBAR; 'sell' sells up to `amount` HBAR. Give an honest, checkable reason: it is published on HCS. " +
      "Returns the market id; check it later with verdict_get_market.",
    parameters: z.object({
      side: z.enum(["buy", "sell"]).describe("buy HBAR with USDC, or sell HBAR for USDC"),
      amount: z.number().positive().describe("maximum input: USDC for a buy, HBAR for a sell"),
      reason: z.string().min(10).max(400).describe("why this trade, in plain words"),
      venue: z.enum(["hedera", "unichain", "tachi"]).optional().describe("where the approved trade runs (default hedera)"),
    }),
    toolType: "transaction",
    execute: async (client: Client, context: Context, params: { side: "buy" | "sell"; amount: number; reason: string; venue?: Proposal["venue"] }) => {
      try {
        autonomousOnly(context);
        const sell = params.side === "sell";
        const amount = params.amount.toFixed(sell ? 8 : 6).replace(/\.?0+$/, "");
        const proposal: Proposal = {
          side: params.side,
          amount,
          reason: params.reason,
          by: cfg.by || "agent-kit",
          ...(params.venue && params.venue !== "hedera" ? { venue: params.venue } : {}),
        };
        const hash = actionHashOf(proposal);
        const data = iface.encodeFunctionData("propose", [sell, ethers.parseUnits(amount, sell ? 8 : 6), hash]);
        const { txId, record } = await callMarket(client, data, 600_000, cfg.subsidyHbar ?? 1);
        const id = Number(record.contractFunctionResult!.getUint256(0));
        // the JSON-RPC relay can lag consensus by a few seconds: wait until it serves the new market
        let m = await market.getMarket(id);
        for (let i = 0; i < 10 && Number(m.closesAt) === 0; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          m = await market.getMarket(id);
        }
        // still lagging: estimate from the policy (display only; the keeper reads the chain)
        const closesAt = Number(m.closesAt) || Math.floor(Date.now() / 1000) + Number((await market.currentPolicy()).forecastWindow);
        const evmTx = record.transactionHash ? ethers.hexlify(record.transactionHash).slice(0, 66) : undefined;
        const msg = { k: "proposal", id, ...proposal, hash, closesAt, ...(evmTx ? { tx: evmTx } : {}) };
        const sub = await new TopicMessageSubmitTransaction().setTopicId(cfg.topicId).setMessage(JSON.stringify(msg)).execute(client);
        const seq = Number((await sub.getReceipt(client)).topicSequenceNumber);
        return json(
          { marketId: id, closesAt, actionHash: hash, transactionId: txId, hcsSeq: seq },
          `Proposed as Verdict market #${id} (${params.side} up to ${amount} ${sell ? "HBAR" : "USDC"}). Forecasting closes in ` +
            `${Math.max(0, closesAt - Math.floor(Date.now() / 1000))} s; the trade runs only if approved. ` +
            `HCS ${cfg.topicId} #${seq} · ${hashscan}/transaction/${txId}`,
        );
      } catch (e) {
        return fail(e);
      }
    },
  };

  const getMarket: Tool = {
    method: "verdict_get_market",
    name: "Get a Verdict market",
    description:
      "Read a Verdict market: its forecasts, the weighted probability P, whether the trade was approved or blocked, the size that ran, " +
      "and (after the horizon) whether the full trade would have stayed within budget. Omit id for the latest market.",
    parameters: z.object({ id: z.number().int().positive().optional().describe("market id; default the latest") }),
    toolType: "query",
    execute: async (_client: Client, _context: Context, params: { id?: number }) => {
      try {
        const id = params.id ?? Number(await market.marketCount());
        if (!id) return json({ marketId: 0 }, "No Verdict markets yet.");
        const [m, o, fs, liveP] = await Promise.all([market.getMarket(id), market.getOutcome(id), market.getForecasts(id), market.probability(id)]);
        const state = STATES[Number(m.state)] ?? "unknown";
        const sell = m.hbarToStable;
        const unit = (x: bigint) => (sell ? `${ethers.formatUnits(x, 8)} HBAR` : `${ethers.formatUnits(x, 6)} USDC`);
        const P = state === "open" ? Number(liveP) : Number(m.probBps);
        const decision = state === "open" ? "open" : state === "refunded" ? "refunded (no quorum)" : m.approved ? "approved" : "blocked";
        const raw = {
          marketId: id,
          state,
          decision,
          probabilityBps: P,
          approved: m.approved,
          executed: m.executed,
          maxAmountIn: unit(m.maxAmountIn),
          approvedAmountIn: unit(m.amountIn),
          closesAt: Number(m.closesAt),
          forecasts: fs.map((f: any) => ({ forecaster: f.forecaster, pBps: Number(f.pBps), stakeHbar: Number(f.stake) / 1e8, newcomer: f.newcomer })),
          outcome: state === "resolved" ? { withinBudget: o.withinBudget, drawdownBps: Number(o.drawdownBps), holdDrawdownBps: Number(o.holdDrawdownBps) } : null,
        };
        let text = `Market #${id}: ${decision}, P ${bps(P)} from ${fs.length} forecast(s).`;
        if (m.approved) text += ` Approved size ${unit(m.amountIn)} of ${unit(m.maxAmountIn)}${m.executed ? ", executed" : ""}.`;
        if (state === "resolved")
          text += ` With the full trade the vault would have lost at most ${bps(o.drawdownBps)}: ${o.withinBudget ? "within" : "OUTSIDE"} budget.`;
        return json(raw, text);
      } catch (e) {
        return fail(e);
      }
    },
  };

  const forecast: Tool = {
    method: "verdict_forecast",
    name: "Forecast on a Verdict market",
    description:
      "Stake HBAR on the probability that the vault, with the market's full proposed trade done, stays within the owner's loss limit over the horizon. " +
      "Paid by a strictly proper scoring rule: your expected payout is highest when you report your true belief. New accounts count for a capped share of P.",
    parameters: z.object({
      id: z.number().int().positive().describe("an open market's id"),
      probability: z.number().min(0).max(1).describe("your probability (0-1) that the vault stays within budget"),
      stakeHbar: z.number().positive().max(100).describe("HBAR to stake (at least the market's minimum, usually 1)"),
    }),
    toolType: "transaction",
    execute: async (client: Client, context: Context, params: { id: number; probability: number; stakeHbar: number }) => {
      try {
        autonomousOnly(context);
        const pBps = Math.round(params.probability * 10_000);
        const data = iface.encodeFunctionData("forecast", [params.id, pBps]);
        const { txId } = await callMarket(client, data, 600_000, params.stakeHbar);
        return json(
          { marketId: params.id, pBps, stakeHbar: params.stakeHbar, transactionId: txId },
          `Staked ${params.stakeHbar} HBAR on ${bps(pBps)} for market #${params.id}. ${hashscan}/transaction/${txId}`,
        );
      } catch (e) {
        return fail(e);
      }
    },
  };

  return {
    name: "verdict",
    version: "0.1.0",
    description: "Gate an agent's trades behind a Verdict decision market on Hedera: propose, forecast, read decisions.",
    tools: () => [getPolicy, proposeTrade, getMarket, forecast],
  };
}

export const verdictPluginToolNames = {
  GET_POLICY: "verdict_get_policy",
  PROPOSE_TRADE: "verdict_propose_trade",
  GET_MARKET: "verdict_get_market",
  FORECAST: "verdict_forecast",
} as const;

/** The account id string of a client's operator, for messages. */
export const operatorOf = (client: Client) => (client.operatorAccountId ? AccountId.fromString(client.operatorAccountId.toString()).toString() : null);
