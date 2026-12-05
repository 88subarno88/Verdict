/**
 * Backtest the Verdict gate on historical HBAR prices (no chain, no keys).
 *
 *   npm run simulate                 # Quant on every decision, ~90 days
 *   SIM_LLM=200 npm run simulate     # also the Claude Analyst on 200 sampled decisions
 *
 * Env: DAYS=90 THETA_BPS=7500 FULL_SIZE_BPS=9500 MAX_DD_BPS=100 HORIZON=3600 SEED=7 SIM_LLM=0
 *      SIM_END=<unix s, a whole hour> moves the data window; the default is pinned to
 *      2026-12-05 00:00 UTC (1796428800) so the published numbers reproduce. The
 *      report records the end it used.
 *
 * Every run compares five books on the real series and on a mirrored one (trend
 * flipped), over the whole period and three 30-day windows: no gate, the Verdict
 * gate (the deployed VerdictMarketV2 rule), the previous v1 rule, a no-model fill at the gate's average fill (same trading volume), a
 * no-model 70% fill, and an all-or-nothing Quant gate. The primary metric is
 * hourly breaches: every hour, does the whole portfolio lose more than the
 * budget within the next hour, whether or not a trade ran.
 * The Claude sample sees anonymised facts: the price is rebased to 1.00 and no
 * dates are shown, so the model cannot recall what HBAR actually did next.
 * It uses its own budget file (cache/llm-sim) and waits when the hourly cap is hit.
 *
 * Writes deployments/sim-report.json and web/public/sim.json.
 */
import fs from "node:fs";
import path from "node:path";
import { candles } from "../runner/sim/data";
import { backtest, mirrorCandles, saneProposer, recklessProposer, type BookName, type Decision, type SimResult } from "../runner/sim/backtest";
import { proposalFacts } from "../runner/context";
import { LlmBudgetError } from "../runner/llm";
import type { Candle } from "../runner/sim/data";

const ROOT = path.join(__dirname, "..");
const n = (k: string, d: number) => Number(process.env[k] || d);

const BOOKS: BookName[] = ["none", "gate", "matched", "fixed70", "binary", "v1"];
const LABEL: Record<BookName, string> = { none: "no gate", gate: "Verdict gate", matched: "same-volume fill", fixed70: "fill 70%", binary: "all-or-nothing", v1: "v1 rule" };
/** Pinned end of the data window (2026-12-05 00:00 UTC), so README numbers reproduce. SIM_END overrides. */
const PINNED_END = 1796428800;

function summary(r: SimResult) {
  const exec = r.decisions.filter((d) => d.share > 0);
  const strip = (b: BookName) => ({ ...r.books[b], curve: undefined });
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
    matchedFill: r.matchedFill,
    books: Object.fromEntries(BOOKS.map((b) => [b, strip(b)])) as Record<BookName, ReturnType<typeof strip>>,
    ci: r.ci,
    windows: r.windows,
    calibration: r.calibration,
    curves: { gate: r.books.gate.curve, none: r.books.none.curve, matched: r.books.matched.curve },
  };
}

function print(name: string, r: SimResult) {
  const s = summary(r);
  const ci = (c: SimResult["ci"]["gateVsNone"]) => `${(c.point * 100).toFixed(0)}% (90% CI ${(c.lo * 100).toFixed(0)}% to ${(c.hi * 100).toFixed(0)}%)`;
  console.log(`\n${name}: ${s.decisions} gate decisions → ${s.approved} approved, ${s.trimmed} trimmed, ${s.blocked} blocked; gate's average fill ${(s.matchedFill * 100).toFixed(1)}%`);
  console.log(`  ${"book".padEnd(18)} ${"final $".padStart(8)} ${"hourly br".padStart(9)} ${"trade br".padStart(8)} ${"max dd".padStart(7)} ${"turnover".padStart(9)} ${"avg exp".padStart(7)}`);
  for (const b of BOOKS) {
    const k = s.books[b];
    console.log(
      `  ${LABEL[b].padEnd(18)} ${k.finalUsd.toFixed(2).padStart(8)} ${String(k.hourlyBreaches).padStart(9)} ${String(k.tradeBreaches).padStart(8)} ${(k.maxDrawdown * 100).toFixed(1).padStart(6)}% ${k.turnover.toFixed(0).padStart(9)} ${(k.avgExposure * 100).toFixed(1).padStart(6)}%`,
    );
  }
  console.log(`  hourly breaches cut vs no gate: ${ci(s.ci.gateVsNone)}; vs same-volume fill: ${ci(s.ci.gateVsMatched)}`);
  for (const [j, w] of s.windows.entries())
    console.log(
      `  window ${j + 1}: hourly breaches ${BOOKS.map((b) => `${LABEL[b]} ${w.books[b].hourlyBreaches}`).join(", ")} | final $ gate ${w.books.gate.finalUsd.toFixed(2)}, no gate ${w.books.none.finalUsd.toFixed(2)}, same-volume ${w.books.matched.finalUsd.toFixed(2)}`,
    );
  console.log(`  Quant Brier ${s.brierQuant.toFixed(4)} | saved $${s.saved.toFixed(2)}, missed $${s.missed.toFixed(2)} (mostly a volume effect)`);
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
    fullSizeBps: n("FULL_SIZE_BPS", 9500),
    maxDrawdown: n("MAX_DD_BPS", 100) / 1e4,
    horizonSec: n("HORIZON", 3600),
    stepSec: 3600,
    feeBps: 30,
    startUsd: 100,
    startExposure: 0.4,
    seed: n("SEED", 7),
  };
  const endSec = process.env.SIM_END ? Number(process.env.SIM_END) : PINNED_END;
  const cs = await candles(days, endSec);
  console.log(`${cs.length} candles, ${new Date(cs[0].t * 1000).toISOString().slice(0, 10)} → ${new Date(cs.at(-1)!.t * 1000).toISOString().slice(0, 10)}`);

  const t0 = Date.now();
  const series = { real: cs, mirrored: mirrorCandles(cs) };
  const runs = {
    real: { reckless: backtest(cs, recklessProposer, params), sane: backtest(cs, saneProposer, params) },
    mirrored: { reckless: backtest(series.mirrored, recklessProposer, params), sane: backtest(series.mirrored, saneProposer, params) },
  };
  for (const [sn, rs] of Object.entries(runs)) for (const [an, r] of Object.entries(rs)) print(`${sn} prices, ${an} agent`, r);
  console.log(`\nbacktests took ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const k = n("SIM_LLM", 0);
  const llm = k > 0 ? await llmSample(cs, runs.real.reckless.decisions, k, { maxDD: params.maxDrawdown, horizon: params.horizonSec, theta: params.thetaBps / 1e4 }) : null;
  if (llm) console.log(`\nClaude Analyst on ${llm.n} sampled decisions: Brier ${llm.brierAnalyst.toFixed(4)} vs Quant ${llm.brierQuant.toFixed(4)} on the same sample`);

  const report = {
    at: new Date().toISOString(),
    data: { source: "Binance HBARUSDT 5m candles", from: cs[0].t, to: cs.at(-1)!.t, candles: cs.length, endSec },
    params,
    method: {
      primary: "hourly breaches: every hour, does the whole portfolio lose more than the budget within the next hour (5-minute lows), whether or not a trade ran",
      books: LABEL,
      gate: "VerdictMarketV2: Quant p in [0.01, 0.99]; buys blocked if p <= theta, else size min(1, (p - theta) / (fullSize - theta)); sells always run in full",
      v1: "previous rule: p in [0.03, 0.97]; both sides sized (p - theta) / (1 - theta), blocked if p <= theta",
      mirrored: "the same candles with every log return negated (trend flipped, same volatility)",
      windows: "the period split into 3 equal windows, each a fresh $100 book",
      ci: "relative cut in hourly breaches, paired 1-day block bootstrap, 500 resamples, fixed seed, 5th-95th percentile",
    },
    priceChange: { real: cs.at(-1)!.c / cs[288].c - 1, mirrored: series.mirrored.at(-1)!.c / series.mirrored[288].c - 1 },
    runs: {
      real: { reckless: summary(runs.real.reckless), sane: summary(runs.real.sane) },
      mirrored: { reckless: summary(runs.mirrored.reckless), sane: summary(runs.mirrored.sane) },
    },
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
