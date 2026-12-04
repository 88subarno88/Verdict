/**
 * Keeper: runs every Verdict market through its life cycle and records each step
 * on the HCS audit topic (and in deployments/verdict-log.jsonl).
 *
 *   every tick:
 *     - sample HBAR/USD -> HCS "price" message (the oracle's audit trail)
 *     - Strategist  : when idle, every STRATEGIST_MINUTES, Claude proposes a trade or holds
 *     - Open        : house forecasters forecast (Quant, then the Claude Analyst,
 *                     then the Claude Contrarian, who sees the others); after the window, close()
 *     - Approved    : push the latest sampled price on-chain, execute() the swap
 *     - Executed    : after the horizon, resolve() with the lowest HCS price sample
 *     - Settled     : house forecasters claim; the proposer reclaims an unused subsidy
 *
 * Run: npm run keeper   (ONCE=1 for a single tick)
 * Env: TICK_SECONDS=30 SAMPLE_SECONDS=120 SLIPPAGE_BPS=50 QUANT_STAKE=5 LLM_STAKE=4
 *      CLAUDE_FORECASTERS=1 (0 = Quant only)  STRATEGIST_MINUTES=0 (0 = off; e.g. 30)
 *      STRATEGIST_MANDATE="..."  STRATEGIST_NEWS_FILE=path  LLM_MAX_PER_HOUR=20
 */
import fs from "node:fs";
import path from "node:path";
import { ethers, network } from "hardhat";
import { GAS, loadVerdict, appendLog, hashscanTx, tinybar, usdc as usdcUnits } from "../scripts/hedera";
import { connectHcs, publish, readTopic, clip, type Hcs, type AuditMessage } from "./hcs";
import { spotUsd, history, historyRange, coverageGaps, toOraclePrice, fromOraclePrice, type PricePoint } from "./price";
import { quantForecast, exposureOf } from "./forecasters/quant";
import { analystForecast, contrarianForecast, type OtherForecast } from "./forecasters/claude";
import { strategize, loadNews, whatIf, type StrategyInput } from "./strategist";
import { proposalFacts, priceFacts, type ProposalFacts } from "./context";
import { proposeAction, findProposal } from "./proposals";
import { LlmBudgetError } from "./llm";
import { roleWallet, ROLES, type Role } from "./wallets";
import type { VerdictMarket, GuardedVault, PriceOracle, ForecasterRegistry } from "../typechain-types";

const TICK = Number(process.env.TICK_SECONDS || "30");
const SAMPLE = Number(process.env.SAMPLE_SECONDS || "120");
const SLIPPAGE_BPS = BigInt(process.env.SLIPPAGE_BPS || "50");
const QUANT_STAKE = Number(process.env.QUANT_STAKE || "5");
const LLM_STAKE = Number(process.env.LLM_STAKE || "4");
const CLAUDE_FORECASTERS = (process.env.CLAUDE_FORECASTERS || "1") !== "0";
const STRATEGIST_MINUTES = Number(process.env.STRATEGIST_MINUTES || "0");
const HBAR_RESERVE = 20; // the Strategist never proposes selling the vault's last 20 HBAR
const ONCE = !!process.env.ONCE;
const STATE_FILE = path.join(__dirname, "..", "deployments", "keeper-state.json");

const State = { None: 0, Open: 1, Approved: 2, Executed: 3, Resolved: 4, Refunded: 5 } as const;
const now = () => Math.floor(Date.now() / 1000);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const short = (e: any) => e?.shortMessage ?? e?.message ?? String(e);
const minB = (a: bigint, b: bigint) => (a < b ? a : b);

type Sample = { price: bigint; usd: number; seq: number; at: number };
type MarketView = Awaited<ReturnType<VerdictMarket["getMarket"]>>;
type Inputs = { facts: ProposalFacts; quant: Parameters<typeof quantForecast>[0] };

class Keeper {
  private sample: Sample | null = null;
  private hist: PricePoint[] = [];
  private histAt = 0;
  private fromId = 1;
  private lastStrategyAt = 0;
  private inputs = new Map<number, Inputs>();
  private attempts = new Map<string, number>();

  constructor(
    private hcs: Hcs,
    private topicId: string,
    private market: VerdictMarket,
    private vault: GuardedVault,
    private oracle: PriceOracle,
    private registry: ForecasterRegistry,
    private owner: string,
  ) {
    if (fs.existsSync(STATE_FILE)) {
      const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      this.fromId = s.fromId ?? 1;
      this.lastStrategyAt = s.lastStrategyAt ?? 0;
    }
  }

  private saveState() {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ fromId: this.fromId, lastStrategyAt: this.lastStrategyAt }) + "\n");
  }

  private async audit(msg: AuditMessage, tx?: string) {
    const seq = await publish(this.hcs, this.topicId, tx ? { ...msg, tx } : msg);
    appendLog("verdict-log", { ...msg, ...(tx ? { tx } : {}), hcsSeq: seq });
    return seq;
  }

  /** Publish a price sample to HCS every SAMPLE seconds (or when forced). */
  async samplePrice(force = false) {
    if (!force && this.sample && now() - this.sample.at < SAMPLE) return;
    const s = await spotUsd();
    const price = toOraclePrice(s.p);
    const seq = await publish(this.hcs, this.topicId, { k: "price", p: Number(price), usd: s.p, src: "coingecko", st: s.t });
    this.sample = { price, usd: s.p, seq, at: now() };
    log(`price $${s.p} (HCS #${seq})`);
  }

  private async history() {
    if (now() - this.histAt > 1800 || this.hist.length === 0) {
      this.hist = await history(1);
      this.histAt = now();
    }
    return this.hist;
  }

  async tick() {
    await this.samplePrice();
    const count = Number(await this.market.marketCount());
    let busy = false;
    for (let id = this.fromId; id <= count; id++) {
      let done = false;
      try {
        const m = await this.market.getMarket(id);
        const st = Number(m.state);
        if (st === State.Open || st === State.Approved) busy = true;
        done = await this.step(id, m);
      } catch (e) {
        log(`#${id} error: ${short(e)}`);
      }
      if (done && id === this.fromId) {
        this.fromId = id + 1;
        this.inputs.delete(id);
        this.saveState();
      }
    }
    if (!busy && STRATEGIST_MINUTES > 0 && now() - this.lastStrategyAt >= STRATEGIST_MINUTES * 60) {
      try {
        await this.strategy();
      } catch (e) {
        log(`strategist: ${short(e)}`);
      }
    }
  }

  /** Advance market `id` by at most one stage; returns true when nothing is left to do. */
  private async step(id: number, m: MarketView): Promise<boolean> {
    switch (Number(m.state)) {
      case State.Open:
        await this.onOpen(id, m);
        return false;
      case State.Approved:
        await this.onApproved(id, m);
        return false;
      case State.Executed:
        await this.onExecuted(id, m);
        return false;
      case State.Resolved:
      case State.Refunded:
        return this.onSettled(id, m);
      default:
        return false;
    }
  }

  // ---------------------------------------------------------------- strategist

  private async strategy() {
    if (!this.sample) return;
    this.lastStrategyAt = now();
    this.saveState();

    const [h, u] = await this.vault.balances();
    const lim = await this.vault.limits();
    const windowOpen = now() < Number(await this.vault.windowStart()) + 86_400;
    const soldH = windowOpen ? await this.vault.hbarSoldInWindow() : 0n;
    const soldU = windowOpen ? await this.vault.stableSoldInWindow() : 0n;
    const hbar = Number(h) / 1e8;
    const usdc = Number(u) / 1e6;
    const pol = await this.market.currentPolicy();
    const hist = await this.history();

    const recentMarkets: StrategyInput["recentMarkets"] = [];
    const n = Number(await this.market.marketCount());
    for (let id = Math.max(1, n - 4); id <= n; id++) {
      const m = await this.market.getMarket(id);
      const st = Number(m.state);
      let result = ["none", "open", "approved", "executed", "resolved", "refunded"][st];
      if (st === State.Refunded) result = Number(m.probBps) > 0 ? "blocked (stakes refunded)" : "refunded";
      if (st >= State.Executed && st !== State.Refunded) {
        const amt = Number(m.amountIn) / (m.hbarToStable ? 1e8 : 1e6);
        result = `executed ${amt} of ${Number(m.maxAmountIn) / (m.hbarToStable ? 1e8 : 1e6)}`;
        if (st === State.Resolved) result += (await this.market.getOutcome(id)).withinBudget ? ", stayed within budget" : ", BREACHED budget";
      }
      recentMarkets.push({
        id,
        side: m.hbarToStable ? "sell" : "buy",
        maxIn: Number(m.maxAmountIn) / (m.hbarToStable ? 1e8 : 1e6),
        P: Number(m.probBps) / 100,
        result,
      });
    }

    const maxAmount = {
      // per-trade cap, what is left of the vault's rolling 24h cap, and what the vault holds
      sellHbar: Math.max(0, Math.min(Number(minB(lim.maxHbarPerTrade, lim.maxHbarPerDay - soldH)) / 1e8, hbar - HBAR_RESERVE)),
      buyUsdc: Math.max(0, Math.min(Number(minB(lim.maxStablePerTrade, lim.maxStablePerDay - soldU)) / 1e6, usdc)),
    };
    const quote = async (sell: boolean, amount: number) =>
      Number(await this.vault.quote(sell, sell ? tinybar(amount.toFixed(2)) : usdcUnits(amount.toFixed(2)))) / (sell ? 1e6 : 1e8);
    const input: StrategyInput = {
      vault: {
        hbar: Math.round(hbar * 100) / 100,
        usdc: Math.round(usdc * 100) / 100,
        valueUsd: Math.round((hbar * this.sample.usd + usdc) * 100) / 100,
        hbarExposurePct: Math.round(exposureOf({ hbar, stable: usdc }, this.sample.usd) * 10_000) / 100,
      },
      price: priceFacts(hist, this.sample.usd),
      policy: {
        maxDrawdownPct: Number(pol.maxDrawdownBps) / 100,
        horizonHours: Number(pol.horizon) / 3600,
        thresholdPct: Number(pol.thresholdBps) / 100,
      },
      maxAmount,
      whatIf: await whatIf({ hbar, stable: usdc }, this.sample.usd, maxAmount, quote),
      recentMarkets,
      news: loadNews(),
      note: "Testnet: the swap pool is off-market (a buy returns far fewer HBAR than the real price implies, a sell far more USDC). Exposure is always measured at the real HBAR/USD price.",
    };

    const d = await strategize(input, { mandate: process.env.STRATEGIST_MANDATE });
    log(`strategist (${d.model}${d.cached ? ", cached" : `, ${(d.ms / 1000).toFixed(1)}s`}): ${d.action} ${d.amount}: ${d.reason}`);
    if (d.action === "hold") {
      await this.audit({ k: "strategy", action: "hold", exposure: input.vault.hbarExposurePct, why: clip(d.reason, 400), model: d.model });
      return;
    }
    const r = await proposeAction(
      this.market,
      this.hcs,
      this.topicId,
      { side: d.action, amount: String(d.amount), reason: d.reason, by: "strategist" },
      { subsidyHbar: process.env.SUBSIDY || "1", extra: { model: d.model, ...(d.clamped ? { clamped: true } : {}) } },
    );
    log(`#${r.id} proposed by the strategist: ${d.action} up to ${d.amount} ${hashscanTx(r.tx)}`);
  }

  // ---------------------------------------------------------------- open markets

  private async onOpen(id: number, m: MarketView) {
    const closesAt = Number(m.closesAt);
    if (now() >= closesAt + 3) {
      const tx = await this.market.close(id, { gasLimit: GAS.close });
      await tx.wait();
      const after = await this.market.getMarket(id);
      const approved = Number(after.state) === State.Approved;
      const n = (await this.market.getForecasts(id)).length;
      await this.audit({ k: "decision", id, P: Number(after.probBps), approved, size: after.amountIn.toString(), n }, tx.hash);
      log(`#${id} closed: P=${Number(after.probBps) / 100}% -> ${approved ? "APPROVED" : "BLOCKED"} (${n} forecasts)`);
      return;
    }
    if (!this.sample) return;
    const open = () => now() < closesAt - 15;
    if (!open()) return;

    const inputs = await this.inputsFor(id, m);
    if (!inputs) return;
    const placed = await this.market.getForecasts(id);
    const has = (role: Role) => placed.some((f) => f.forecaster === roleWallet(role).address);

    if (!has("quant")) {
      const f = quantForecast(inputs.quant);
      await this.forecastAs("quant", id, f.pBps, f.stakeHbar, { why: clip(f.reason, 300) });
      log(`#${id} quant p=${f.pBps / 100}% stake ${f.stakeHbar} HBAR: ${f.reason}`);
    }
    if (!CLAUDE_FORECASTERS) return;

    if (!has("analyst") && open() && this.tryOnce(`${id}:analyst`)) {
      try {
        const f = await analystForecast(inputs.facts, LLM_STAKE);
        if (open()) {
          await this.forecastAs("analyst", id, f.pBps, f.stakeHbar, { why: clip(f.reason, 300), conf: f.confidence, model: f.model });
          log(`#${id} analyst p=${f.pBps / 100}% (conf ${f.confidence}, ${(f.ms / 1000).toFixed(1)}s): ${f.reason}`);
        }
      } catch (e) {
        log(`#${id} analyst failed: ${short(e)}`);
        if (e instanceof LlmBudgetError) return;
      }
    }

    if (!has("contrarian") && open() && this.tryOnce(`${id}:contrarian`)) {
      const others = await this.othersOn(id);
      try {
        const f = await contrarianForecast(inputs.facts, others, LLM_STAKE);
        if (open()) {
          await this.forecastAs("contrarian", id, f.pBps, f.stakeHbar, { why: clip(f.reason, 300), conf: f.confidence, model: f.model });
          log(`#${id} contrarian p=${f.pBps / 100}% (conf ${f.confidence}, ${(f.ms / 1000).toFixed(1)}s): ${f.reason}`);
        }
      } catch (e) {
        log(`#${id} contrarian failed: ${short(e)}`);
      }
    }
  }

  /** At most two LLM attempts per market and role (a failure must not loop the budget away). */
  private tryOnce(key: string) {
    const n = this.attempts.get(key) ?? 0;
    this.attempts.set(key, n + 1);
    return n < 2;
  }

  /** The forecasts placed so far, with their reasons from the local audit log. */
  private async othersOn(id: number): Promise<OtherForecast[]> {
    const file = path.join(__dirname, "..", "deployments", "verdict-log.jsonl");
    const out: OtherForecast[] = [];
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.includes('"forecast"')) continue;
      const j = JSON.parse(line);
      if (j.k === "forecast" && j.id === id && j.by !== "contrarian") out.push({ by: j.by, p: j.p / 10_000, reason: j.why ?? "" });
    }
    return out;
  }

  /** Facts for market `id`, built once: vault, quote, price history, policy and the verified proposal text. */
  private async inputsFor(id: number, m: MarketView): Promise<Inputs | null> {
    const cached = this.inputs.get(id);
    if (cached) return cached;
    const pol = await this.market.getPolicy(id);
    const openedAt = Number(m.closesAt) - Number(pol.forecastWindow);
    const found = await findProposal(this.topicId, id, m.actionHash, [openedAt - 120, Number(m.closesAt)]);
    if (!found && now() < openedAt + 60) return null; // the mirror node may lag a few seconds; retry next tick
    const [h, u] = await this.vault.balances();
    const quoted = await this.vault.quote(m.hbarToStable, m.maxAmountIn);
    const inUnits = m.hbarToStable ? 1e8 : 1e6;
    const outUnits = m.hbarToStable ? 1e6 : 1e8;
    const quant = {
      vault: { hbar: Number(h) / 1e8, stable: Number(u) / 1e6 },
      hbarToStable: m.hbarToStable,
      amountIn: Number(m.maxAmountIn) / inUnits,
      quotedOut: Number(quoted) / outUnits,
      priceUsd: this.sample!.usd,
      history: await this.history(),
      maxDrawdown: Number(pol.maxDrawdownBps) / 1e4,
      horizonSec: Number(pol.horizon),
      baseStakeHbar: QUANT_STAKE,
    };
    const facts = proposalFacts({
      ...quant,
      reason: found ? found.proposal.reason : "(proposal text not found on HCS)",
      reasonVerified: found?.verified ?? false,
      threshold: Number(pol.thresholdBps) / 1e4,
    });
    if (found && !found.verified) log(`#${id} WARNING: proposal text on HCS does not match the on-chain actionHash`);
    const inputs = { facts, quant };
    this.inputs.set(id, inputs);
    return inputs;
  }

  private async forecastAs(role: Role, id: number, pBps: number, stakeHbar: number, extra: Record<string, unknown>) {
    const w = roleWallet(role, ethers.provider);
    const stake = ethers.parseEther(stakeHbar.toFixed(2));
    const bal = await ethers.provider.getBalance(w.address);
    if (bal < stake + ethers.parseEther("3")) {
      log(`#${id} ${role} wallet low (${ethers.formatEther(bal)} HBAR); run npm run fund:agents`);
      return;
    }
    const c = await this.registry.weightOf(w.address);
    const tx = await this.market.connect(w).forecast(id, pBps, { value: stake, gasLimit: GAS.forecast });
    await tx.wait();
    await this.audit({ k: "forecast", id, by: role, p: pBps, stake: stakeHbar, c: Number(c), ...extra }, tx.hash);
  }

  // ---------------------------------------------------------------- execution and settlement

  private async onApproved(id: number, m: MarketView) {
    const pol = await this.market.getPolicy(id);
    if (now() > Number(m.closesAt) + Number(pol.execWindow)) {
      const tx = await this.market.expire(id, { gasLimit: GAS.close });
      await tx.wait();
      await this.audit({ k: "decision", id, expired: true }, tx.hash);
      log(`#${id} expired before execution; refunded`);
      return;
    }
    // the vault's own cooldown still applies
    const [last, lim] = [await this.vault.lastTradeAt(), await this.vault.limits()];
    if (last !== 0n && now() < Number(last) + Number(lim.cooldown)) {
      log(`#${id} waiting for the vault cooldown`);
      return;
    }
    await this.samplePrice(true);
    const push = await this.oracle.push(this.sample!.price, this.sample!.seq, { gasLimit: GAS.push });
    await push.wait();

    const quoted = await this.vault.quote(m.hbarToStable, m.amountIn);
    const minOut = (quoted * (10_000n - SLIPPAGE_BPS)) / 10_000n;
    const tx = await this.market.execute(id, minOut, { gasLimit: GAS.execute });
    await tx.wait();
    const after = await this.market.getMarket(id);
    await this.audit(
      {
        k: "exec",
        id,
        side: m.hbarToStable ? "sell" : "buy",
        in: after.amountIn.toString(),
        out: after.amountOut.toString(),
        startPrice: Number(this.sample!.price),
        priceSeq: this.sample!.seq,
      },
      tx.hash,
    );
    log(`#${id} EXECUTED ${hashscanTx(tx.hash)}`);
  }

  private async onExecuted(id: number, m: MarketView) {
    const pol = await this.market.getPolicy(id);
    const start = Number(m.executedAt);
    const due = start + Number(pol.horizon);
    if (now() < due + 20) return; // give the mirror node time to show the last samples

    const o = await this.market.getOutcome(id);
    const samples = (await readTopic(this.topicId, start, due)).filter((e) => e.msg.k === "price");
    let minPrice = o.startPrice;
    for (const s of samples) {
      const p = BigInt(s.msg.p as number);
      if (p > 0n && p < minPrice) minPrice = p;
    }
    const seqFrom = samples[0]?.seq ?? 0;
    let seqTo = samples.at(-1)?.seq ?? 0;

    // If the runner was offline during part of the horizon, fill the gaps from
    // CoinGecko's 5-minute history and publish what was used, so the resolution
    // never silently rests on a partial window.
    const gaps = coverageGaps(start, due, samples.map((s) => s.at), Math.max(3 * SAMPLE, 360));
    let backfill: { seq: number; n: number; gapSec: number } | null = null;
    if (gaps.length > 0) {
      const pts = (await historyRange(start, due)).filter((x) => gaps.some(([a, b]) => x.t > a && x.t < b));
      const gapSec = gaps.reduce((acc, [a, b]) => acc + (b - a), 0);
      const seq = await this.audit({
        k: "backfill",
        id,
        src: "coingecko-range",
        gaps,
        pts: pts.slice(0, 24).map((x) => [x.t, Number(toOraclePrice(x.p))]),
      });
      for (const x of pts) {
        const p = toOraclePrice(x.p);
        if (p > 0n && p < minPrice) minPrice = p;
      }
      seqTo = seq;
      backfill = { seq, n: pts.length, gapSec };
      log(`#${id} HCS samples miss ${gapSec}s of the horizon; backfilled ${pts.length} points (HCS #${seq})`);
    }
    const tx = await this.market.resolve(id, minPrice, seqFrom, seqTo, { gasLimit: GAS.resolve });
    await tx.wait();
    const out = await this.market.getOutcome(id);
    await this.audit(
      {
        k: "resolve",
        id,
        within: out.withinBudget,
        ddBps: Number(out.drawdownBps),
        minPrice: Number(minPrice),
        samples: samples.length,
        seqFrom,
        seqTo,
        ...(backfill ? { backfillSeq: backfill.seq, backfillPts: backfill.n, gapSec: backfill.gapSec } : {}),
      },
      tx.hash,
    );
    log(
      `#${id} resolved: drawdown ${Number(out.drawdownBps) / 100}% -> ${out.withinBudget ? "WITHIN budget" : "BREACH"}` +
        ` (min $${fromOraclePrice(minPrice)} over ${samples.length} samples)`,
    );
  }

  /** Claims for house wallets and the proposer's subsidy; true when nothing is left. */
  private async onSettled(id: number, m: MarketView): Promise<boolean> {
    for (const role of ROLES) {
      const w = roleWallet(role, ethers.provider);
      const amount = await this.market.payoutOf(id, w.address);
      if (amount === 0n) continue;
      const tx = await this.market.connect(w).claim(id, { gasLimit: GAS.claim });
      await tx.wait();
      // payoutOf is in tinybars inside the contract
      await this.audit({ k: "claim", id, by: role, tinybar: amount.toString() }, tx.hash);
      log(`#${id} ${role} claimed ${Number(amount) / 1e8} HBAR`);
    }
    if (m.proposer === this.owner && m.subsidy > 0n) {
      const o = await this.market.getOutcome(id);
      const refundable = Number(m.state) === State.Refunded || o.scoreSum === 0n;
      if (refundable && !o.subsidyClaimed) {
        const tx = await this.market.reclaimSubsidy(id, { gasLimit: GAS.claim });
        await tx.wait();
        log(`#${id} subsidy returned`);
      }
    }
    return true;
  }
}

async function main() {
  if (network.name !== "hederaTestnet") throw new Error("Run with --network hederaTestnet");
  const dep = loadVerdict();
  const [owner] = await ethers.getSigners();
  const market = await ethers.getContractAt("VerdictMarket", dep.verdict.market);
  const vault = await ethers.getContractAt("GuardedVault", dep.vault);
  const oracle = await ethers.getContractAt("PriceOracle", dep.verdict.oracle);
  const registry = await ethers.getContractAt("ForecasterRegistry", dep.verdict.registry);
  const hcs = await connectHcs();
  const keeper = new Keeper(hcs, dep.verdict.topicId, market, vault, oracle, registry, owner.address);
  log(
    `keeper on market ${dep.verdict.market}, HCS topic ${dep.verdict.topicId}; ` +
      `claude forecasters ${CLAUDE_FORECASTERS ? "on" : "off"}, strategist ${STRATEGIST_MINUTES > 0 ? `every ${STRATEGIST_MINUTES} min` : "off"}`,
  );

  let stop = false;
  process.on("SIGINT", () => (stop = true));
  try {
    do {
      try {
        await keeper.tick();
      } catch (e) {
        log("tick failed:", short(e));
      }
      if (ONCE) break;
      for (let i = 0; i < TICK && !stop; i++) await new Promise((r) => setTimeout(r, 1000));
    } while (!stop);
  } finally {
    hcs.client.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
