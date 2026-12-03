/**
 * Keeper: runs every Verdict market through its life cycle and records each step
 * on the HCS audit topic (and in deployments/verdict-log.jsonl).
 *
 *   every tick:
 *     - sample HBAR/USD -> HCS "price" message (the oracle's audit trail)
 *     - Open      : house forecasters forecast; after the window, close()
 *     - Approved  : push the latest sampled price on-chain, execute() the swap
 *     - Executed  : after the horizon, resolve() with the lowest HCS price sample
 *     - Settled   : house forecasters claim; the proposer reclaims an unused subsidy
 *
 * Run: npm run keeper   (ONCE=1 for a single tick)
 * Env: TICK_SECONDS=30 SAMPLE_SECONDS=120 SLIPPAGE_BPS=50 QUANT_STAKE=5
 */
import fs from "node:fs";
import path from "node:path";
import { ethers, network } from "hardhat";
import { GAS, loadVerdict, appendLog, hashscanTx } from "../scripts/hedera";
import { connectHcs, publish, readTopic, clip, type Hcs, type AuditMessage } from "./hcs";
import { spotUsd, history, toOraclePrice, fromOraclePrice, type PricePoint } from "./price";
import { quantForecast } from "./forecasters/quant";
import { roleWallet, ROLES } from "./wallets";
import type { VerdictMarket, GuardedVault, PriceOracle, ForecasterRegistry } from "../typechain-types";

const TICK = Number(process.env.TICK_SECONDS || "30");
const SAMPLE = Number(process.env.SAMPLE_SECONDS || "120");
const SLIPPAGE_BPS = BigInt(process.env.SLIPPAGE_BPS || "50");
const QUANT_STAKE = Number(process.env.QUANT_STAKE || "5");
const ONCE = !!process.env.ONCE;
const STATE_FILE = path.join(__dirname, "..", "deployments", "keeper-state.json");

const State = { None: 0, Open: 1, Approved: 2, Executed: 3, Resolved: 4, Refunded: 5 } as const;
const now = () => Math.floor(Date.now() / 1000);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const short = (e: any) => e?.shortMessage ?? e?.message ?? String(e);

type Sample = { price: bigint; usd: number; seq: number; at: number };

class Keeper {
  private sample: Sample | null = null;
  private hist: PricePoint[] = [];
  private histAt = 0;
  private fromId = 1;

  constructor(
    private hcs: Hcs,
    private topicId: string,
    private market: VerdictMarket,
    private vault: GuardedVault,
    private oracle: PriceOracle,
    private registry: ForecasterRegistry,
    private owner: string,
  ) {
    if (fs.existsSync(STATE_FILE)) this.fromId = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).fromId ?? 1;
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
    for (let id = this.fromId; id <= count; id++) {
      let done = false;
      try {
        done = await this.step(id);
      } catch (e) {
        log(`#${id} error: ${short(e)}`);
      }
      if (done && id === this.fromId) {
        this.fromId = id + 1;
        fs.writeFileSync(STATE_FILE, JSON.stringify({ fromId: this.fromId }) + "\n");
      }
    }
  }

  /** Advance market `id` by at most one stage; returns true when nothing is left to do. */
  private async step(id: number): Promise<boolean> {
    const m = await this.market.getMarket(id);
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

  private async onOpen(id: number, m: Awaited<ReturnType<VerdictMarket["getMarket"]>>) {
    const closesAt = Number(m.closesAt);
    if (now() >= closesAt + 3) {
      const tx = await this.market.close(id, { gasLimit: GAS.close });
      await tx.wait();
      const after = await this.market.getMarket(id);
      const approved = Number(after.state) === State.Approved;
      const n = (await this.market.getForecasts(id)).length;
      await this.audit({ k: "decision", id, P: Number(after.probBps), approved, size: after.amountIn.toString(), n }, tx.hash);
      log(`#${id} closed: P=${Number(after.probBps) / 100}% -> ${approved ? "APPROVED" : "BLOCKED"}`);
      return;
    }
    if (now() < closesAt - 15) await this.quantForecast(id, m);
  }

  private async quantForecast(id: number, m: Awaited<ReturnType<VerdictMarket["getMarket"]>>) {
    const quant = roleWallet("quant", ethers.provider);
    const already = (await this.market.getForecasts(id)).some((f) => f.forecaster === quant.address);
    if (already || !this.sample) return;

    const pol = await this.market.getPolicy(id);
    const [h, u] = await this.vault.balances();
    const quoted = await this.vault.quote(m.hbarToStable, m.maxAmountIn);
    const inUnits = m.hbarToStable ? 1e8 : 1e6;
    const outUnits = m.hbarToStable ? 1e6 : 1e8;
    const f = quantForecast({
      vault: { hbar: Number(h) / 1e8, stable: Number(u) / 1e6 },
      hbarToStable: m.hbarToStable,
      amountIn: Number(m.maxAmountIn) / inUnits,
      quotedOut: Number(quoted) / outUnits,
      priceUsd: this.sample.usd,
      history: await this.history(),
      maxDrawdown: Number(pol.maxDrawdownBps) / 1e4,
      horizonSec: Number(pol.horizon),
      baseStakeHbar: QUANT_STAKE,
    });

    const stake = ethers.parseEther(f.stakeHbar.toFixed(2));
    const bal = await ethers.provider.getBalance(quant.address);
    if (bal < stake + ethers.parseEther("3")) {
      log(`#${id} quant wallet low (${ethers.formatEther(bal)} HBAR); run npm run fund:agents`);
      return;
    }
    const c = await this.registry.weightOf(quant.address);
    const tx = await this.market.connect(quant).forecast(id, f.pBps, { value: stake, gasLimit: GAS.forecast });
    await tx.wait();
    await this.audit(
      { k: "forecast", id, by: "quant", p: f.pBps, stake: f.stakeHbar, c: Number(c), why: clip(f.reason, 300) },
      tx.hash,
    );
    log(`#${id} quant p=${f.pBps / 100}% stake ${f.stakeHbar} HBAR: ${f.reason}`);
  }

  private async onApproved(id: number, m: Awaited<ReturnType<VerdictMarket["getMarket"]>>) {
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

  private async onExecuted(id: number, m: Awaited<ReturnType<VerdictMarket["getMarket"]>>) {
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
    const seqTo = samples.at(-1)?.seq ?? 0;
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
      },
      tx.hash,
    );
    log(
      `#${id} resolved: drawdown ${Number(out.drawdownBps) / 100}% -> ${out.withinBudget ? "WITHIN budget" : "BREACH"}` +
        ` (min $${fromOraclePrice(minPrice)} over ${samples.length} samples)`,
    );
  }

  /** Claims for house wallets and the proposer's subsidy; true when nothing is left. */
  private async onSettled(id: number, m: Awaited<ReturnType<VerdictMarket["getMarket"]>>): Promise<boolean> {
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
  log(`keeper on market ${dep.verdict.market}, HCS topic ${dep.verdict.topicId}`);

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
