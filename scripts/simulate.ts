/**
 * Backtest the Verdict gate on historical HBAR prices (no chain, no keys).
 *
 *   npm run simulate                 # Quant on every decision, ~90 days
 *   SIM_LLM=200 npm run simulate     # also the Claude Analyst on 200 sampled decisions
 *
 * Env: DAYS=90 THETA_BPS=7500 MAX_DD_BPS=100 HORIZON=3600 SEED=7 SIM_LLM=0
 * The Claude sample sees anonymised facts: the price is rebased to 1.00 and no
 * dates are shown, so the model cannot recall what HBAR actually did next.
 * It uses its own budget file (cache/llm-sim) and waits when the hourly cap is hit.
 *
 * Writes deployments/sim-report.json and web/public/sim.json.
 */
import fs from "node:fs";
import path from "node:path";
import { candles } from "../runner/sim/data";
import { backtest, saneProposer, recklessProposer, type Decision, type SimResult } from "../runner/sim/backtest";
import { proposalFacts } from "../runner/context";
import { LlmBudgetError } from "../runner/llm";
import type { Candle } from "../runner/sim/data";

const ROOT = path.join(__dirname, "..");
const n = (k: string, d: number) => Number(process.env[k] || d);

function summary(r: SimResult) {
  const exec = r.decisions.filter((d) => d.share > 0);
  return {
    decisions: r.decisions.length,
    approved: r.approved,
    trimmed: r.trimmed,
    blocked: r.blocked,
    breachRateFull: r.decisions.filter((d) => d.breachFull).length / Math.max(1, r.decisions.length),
    breachRateExecuted: exec.filter((d) => d.breachFull).length / Math.max(1, exec.length),
    saved: r.saved,
    missed: r.missed,
    brierQuant: r.brier,
    gated: { ...r.gated, curve: undefined },
    ungated: { ...r.ungated, curve: undefined },
    calibration: r.calibration,
  };
}

/** Stratified sample over p, so the hard cases (p near θ) are covered. */
function sample(ds: Decision[], k: number): Decision[] {
  const buckets = [0, 0.5, 0.75, 0.9, 0.97, 1.01];
  const per = Math.ceil(k / (buckets.length - 1));
  const out: Decision[] = [];
  for (let b = 0; b < buckets.length - 1; b++) {
    const xs = ds.filter((d) => d.p >= buckets[b] && d.p < buckets[b + 1]);
    const stride = Math.max(1, Math.floor(xs.length / per));
    for (let i = 0; i < xs.length && out.filter((d) => d.p >= buckets[b] && d.p < buckets[b + 1]).length < per; i += stride) out.push(xs[i]);
  }
  return out.slice(0, k);
}

async function llmSample(cs: Candle[], ds: Decision[], k: number, params: { maxDD: number; horizon: number; theta: number }) {
  process.env.LLM_CACHE_DIR ||= path.join(ROOT, "cache", "llm-sim");
  process.env.LLM_MAX_PER_HOUR ||= "30";
  const { analystForecast } = await import("../runner/forecasters/claude");
  const idx = new Map(cs.map((c, i) => [c.t, i]));
  const picks = sample(ds, k);
  const rows: { p: number; quant: number; out: number }[] = [];
  for (const [j, d] of picks.entries()) {
    const i = idx.get(d.t)!;
    const price = cs[i].c;
    const V = 100;
    const pf = { hbar: d.exposureBefore * V, stable: (1 - d.exposureBefore) * V }; // price rebased to 1.00
    const buy = d.exposureTarget > d.exposureBefore;
    const amount = Math.abs(d.exposureTarget - d.exposureBefore) * V;
    const history = cs.slice(i - 288, i + 1).map((c) => ({ t: 1_000_000_000 + (c.t - d.t), p: c.c / price }));
    const facts = proposalFacts({
      vault: pf,
      hbarToStable: !buy,
      amountIn: amount,
      quotedOut: amount * 0.997,
      reason: "Rebalance toward the target exposure.",
      reasonVerified: true,
      priceUsd: 1,
      history,
      maxDrawdown: params.maxDD,
      horizonSec: params.horizon,
      threshold: params.theta,
    });
    for (;;) {
      try {
        const f = await analystForecast(facts);
        rows.push({ p: f.p, quant: d.p, out: d.breachFull ? 0 : 1 });
        console.log(`llm ${j + 1}/${picks.length}: analyst ${f.p.toFixed(2)} quant ${d.p.toFixed(2)} outcome ${d.breachFull ? "breach" : "ok"}${f.cached ? " (cached)" : ""}`);
        break;
      } catch (e) {
        if (e instanceof LlmBudgetError) {
          console.log(`  ${e.message}; waiting 5 min`);
          await new Promise((r) => setTimeout(r, 300_000));
        } else {
          console.log(`  analyst failed: ${(e as Error).message}; skipping`);
          break;
        }
      }
    }
  }
  const brier = (key: "p" | "quant") => rows.reduce((a, r) => a + (r[key] - r.out) ** 2, 0) / Math.max(1, rows.length);
  return { n: rows.length, brierAnalyst: brier("p"), brierQuant: brier("quant"), breachRate: rows.filter((r) => r.out === 0).length / Math.max(1, rows.length) };
}

async function main() {
  const days = n("DAYS", 90);
  const params = {
    thetaBps: n("THETA_BPS", 7500),
    maxDrawdown: n("MAX_DD_BPS", 100) / 1e4,
    horizonSec: n("HORIZON", 3600),
    stepSec: 3600,
    feeBps: 30,
    startUsd: 100,
    startExposure: 0.4,
    seed: n("SEED", 7),
  };
  const cs = await candles(days);
  console.log(`${cs.length} candles, ${new Date(cs[0].t * 1000).toISOString().slice(0, 10)} → ${new Date(cs.at(-1)!.t * 1000).toISOString().slice(0, 10)}`);

  const runs = { sane: backtest(cs, saneProposer, params), reckless: backtest(cs, recklessProposer, params) };
  for (const [name, r] of Object.entries(runs)) {
    const s = summary(r);
    console.log(
      `\n${name}: ${s.decisions} proposals → ${s.approved} approved, ${s.trimmed} trimmed, ${s.blocked} blocked\n` +
        `  breach rate if all ran: ${(s.breachRateFull * 100).toFixed(1)}%  | of the ones the gate let through: ${(s.breachRateExecuted * 100).toFixed(1)}%\n` +
        `  budget breaches: gated ${s.gated.breaches} vs ungated ${s.ungated.breaches}\n` +
        `  max drawdown: gated ${(s.gated.maxDrawdown * 100).toFixed(1)}% vs ungated ${(s.ungated.maxDrawdown * 100).toFixed(1)}%\n` +
        `  final value ($100 start): gated $${s.gated.finalUsd.toFixed(2)} vs ungated $${s.ungated.finalUsd.toFixed(2)}\n` +
        `  money saved $${s.saved.toFixed(2)}, money missed $${s.missed.toFixed(2)} | Quant Brier ${s.brierQuant.toFixed(4)}`,
    );
  }

  const k = n("SIM_LLM", 0);
  const llm = k > 0 ? await llmSample(cs, runs.reckless.decisions, k, { maxDD: params.maxDrawdown, horizon: params.horizonSec, theta: params.thetaBps / 1e4 }) : null;
  if (llm) console.log(`\nClaude Analyst on ${llm.n} sampled decisions: Brier ${llm.brierAnalyst.toFixed(4)} vs Quant ${llm.brierQuant.toFixed(4)} on the same sample`);

  const report = {
    at: new Date().toISOString(),
    data: { source: "Binance HBARUSDT 5m candles", from: cs[0].t, to: cs.at(-1)!.t, candles: cs.length },
    params,
    sane: { ...summary(runs.sane), curves: { gated: runs.sane.gated.curve, ungated: runs.sane.ungated.curve } },
    reckless: { ...summary(runs.reckless), curves: { gated: runs.reckless.gated.curve, ungated: runs.reckless.ungated.curve } },
    llm,
  };
  // keep a previous LLM result if this run skipped the sample
  const file = path.join(ROOT, "deployments", "sim-report.json");
  if (!llm && fs.existsSync(file)) report.llm = JSON.parse(fs.readFileSync(file, "utf8")).llm ?? null;
  fs.writeFileSync(file, JSON.stringify(report, null, 1) + "\n");
  fs.mkdirSync(path.join(ROOT, "web", "public"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "web", "public", "sim.json"), JSON.stringify(report));
  console.log(`\nwrote deployments/sim-report.json and web/public/sim.json`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
