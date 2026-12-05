import { useEffect, useState } from "react";

type BookName = "none" | "gate" | "v1" | "matched" | "fixed70" | "binary";
type Book = {
  finalUsd: number;
  maxDrawdown: number;
  hourlyBreaches: number;
  hours: number;
  tradeBreaches: number;
  trades: number;
  proposals: number;
  avgFill: number;
  turnover: number;
  avgExposure: number;
};
type Ci = { point: number; lo: number; hi: number; resamples: number; blockHours: number };
type Run = {
  decisions: number;
  approved: number;
  trimmed: number;
  blocked: number;
  brierQuant: number;
  matchedFill: number;
  books: Record<BookName, Book>;
  ci: { gateVsNone: Ci; gateVsMatched: Ci };
  windows: { from: number; to: number; matchedFill: number; books: Record<BookName, Book> }[];
  calibration: { lo: number; hi: number; n: number; meanP: number; freq: number }[];
  curves: { gate: [number, number][]; none: [number, number][]; matched: [number, number][] };
};
type Agent = "reckless" | "sane";
type Series = "real" | "mirrored";
type Report = {
  at: string;
  data: { source: string; from: number; to: number; candles: number };
  params: { thetaBps: number; fullSizeBps: number; maxDrawdown: number; horizonSec: number; startUsd: number; startExposure: number };
  priceChange: Record<Series, number>;
  runs: Record<Series, Record<Agent, Run>>;
  llm: { n: number; brierAnalyst: number; brierQuant: number; breachRate: number } | null;
};

const W = 760;
const H = 190;
const PAD = { l: 44, r: 12, t: 10, b: 22 };
const AGENTS: Record<Agent, string> = { reckless: "Reckless agent", sane: "Sane agent" };
const SERIES: Record<Series, string> = { real: "Real prices", mirrored: "Trend flipped" };
const ROWS: { k: BookName; label: string; note: string }[] = [
  { k: "gate", label: "Verdict gate", note: "the forecast sizes each buy; sells pass" },
  { k: "none", label: "No gate", note: "every proposal runs in full" },
  { k: "matched", label: "Same volume, no model", note: "every trade runs at the gate's average fill" },
  { k: "fixed70", label: "70% of every trade, no model", note: "" },
  { k: "binary", label: "All-or-nothing gate", note: "same forecast, a buy runs in full or not at all" },
];
const COLORS = { gate: "var(--green)", none: "var(--amber)", matched: "var(--blue)" } as const;

function Curves({ run }: { run: Run }) {
  const lines = [
    { k: "none" as const, label: "no gate", w: 1.4, o: 0.85 },
    { k: "matched" as const, label: "same volume, no model", w: 1.4, o: 0.85 },
    { k: "gate" as const, label: "Verdict gate", w: 1.8, o: 1 },
  ];
  const g = run.curves.gate;
  if (g.length < 2) return null;
  const t0 = g[0][0];
  const t1 = g.at(-1)![0];
  const vs = lines.flatMap((l) => run.curves[l.k].map((p) => p[1]));
  const lo = Math.min(...vs) * 0.97;
  const hi = Math.max(...vs) * 1.03;
  const x = (t: number) => PAD.l + ((t - t0) / (t1 - t0)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + (1 - (v - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
  const path = (c: [number, number][]) => c.map(([t, v], i) => `${i ? "L" : "M"}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const ticksY = [0, 0.33, 0.66, 1].map((f) => lo + f * (hi - lo));
  const ticksX = [0, 0.25, 0.5, 0.75, 1].map((f) => t0 + f * (t1 - t0));
  return (
    <div className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Vault value over the backtest: Verdict gate, no gate, and same volume without a model">
        {ticksY.map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} stroke="var(--line)" />
            <text x={PAD.l - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill="var(--faint)" fontFamily="var(--mono)">
              ${v.toFixed(0)}
            </text>
          </g>
        ))}
        {ticksX.map((t) => (
          <text key={t} x={x(t)} y={H - 5} textAnchor="middle" fontSize="10" fill="var(--faint)">
            {new Date(t * 1000).toLocaleDateString([], { month: "short", day: "numeric" })}
          </text>
        ))}
        {lines.map((l) => (
          <path key={l.k} d={path(run.curves[l.k])} fill="none" stroke={COLORS[l.k]} strokeWidth={l.w} strokeLinejoin="round" opacity={l.o} />
        ))}
      </svg>
      <div className="legend">
        {lines
          .slice()
          .reverse()
          .map((l) => (
            <span key={l.k}>
              <i style={{ background: COLORS[l.k] }} />
              {l.label}
            </span>
          ))}
      </div>
    </div>
  );
}

const usd = (v: number) => `$${v.toFixed(2)}`;
const pc = (v: number, d = 1) => `${(v * 100).toFixed(d)}%`;
const pct0 = (v: number) => `${Math.round(v * 100)}%`;
const range = (c: Ci) => `90% range ${pct0(c.lo)} to ${pct0(c.hi)}`;
const day = (t: number) => new Date(t * 1000).toLocaleDateString([], { month: "short", day: "numeric" });

function share(x: number) {
  if (x >= 0.45 && x < 0.55) return "about half";
  if (x >= 0.28 && x < 0.4) return "about a third";
  if (x >= 0.2 && x < 0.28) return "about a quarter";
  return pct0(x);
}

/** One plain-English line, worded from the numbers (no claim the data doesn't back). */
function takeaway(r: Run) {
  const c = r.ci.gateVsNone;
  const risk = c.lo > 0 ? `Cuts hours over the risk budget by ${share(c.point)} (${pct0(c.point)}, ${range(c)})` : `No clear change in hours over the risk budget (${pct0(c.point)}, ${range(c)})`;
  const d = r.books.gate.finalUsd / r.books.matched.finalUsd - 1;
  const pnl = Math.abs(d) < 0.05 ? "final value about neutral once trading volume is matched" : `final value ${pct0(Math.abs(d))} ${d > 0 ? "ahead of" : "behind"} the same-volume baseline`;
  return `${risk}; ${pnl}. The gate prices risk; it doesn't pick direction.`;
}

export function Backtest() {
  const [rep, setRep] = useState<Report | null>(null);
  const [err, setErr] = useState(false);
  const [agent, setAgent] = useState<Agent>("reckless");
  const [series, setSeries] = useState<Series>("real");
  useEffect(() => {
    fetch("./sim.json")
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((j: Report) => (j.runs ? setRep(j) : Promise.reject()))
      .catch(() => setErr(true));
  }, []);

  if (err) return <div className="empty small">No backtest published yet (run npm run simulate).</div>;
  if (!rep) return <div className="skeleton" style={{ height: 160 }} />;
  const r = rep.runs[series][agent];
  const b = r.books;
  const days = Math.round((rep.data.to - rep.data.from) / 86400);

  const toggle = <K extends string>(opts: Record<K, string>, cur: K, set: (k: K) => void) => (
    <div style={{ display: "flex", gap: 6 }}>
      {(Object.keys(opts) as K[]).map((k) => (
        <button key={k} className="btn small" aria-pressed={k === cur} style={k === cur ? { borderColor: "var(--faint)", color: "var(--text)" } : { color: "var(--muted)" }} onClick={() => set(k)}>
          {opts[k]}
        </button>
      ))}
    </div>
  );

  return (
    <div>
      <div style={{ display: "flex", gap: 6, justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
        <span className="small muted">
          {days} days of HBAR prices ({rep.data.source}), one proposal per hour, ${rep.params.startUsd} start at {pc(rep.params.startExposure, 0)} HBAR. Risk budget: lose at most{" "}
          {pc(rep.params.maxDrawdown, 0)} within {rep.params.horizonSec / 3600}h.
        </span>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          {toggle(AGENTS, agent, setAgent)}
          {toggle(SERIES, series, setSeries)}
        </div>
      </div>
      <p className="small muted" style={{ margin: "0 0 10px" }}>
        {agent === "reckless" ? "A reckless or compromised agent: chases momentum with big swings, up to 95% HBAR." : "Follows the live Strategist's mandate: 25–60% HBAR, leaning with the 6h trend."}{" "}
        {series === "real"
          ? `Real prices: HBAR ${pc(rep.priceChange.real, 0)} over the period.`
          : `Trend flipped: the same moves upside down (HBAR ${rep.priceChange.mirrored > 0 ? "+" : ""}${pc(rep.priceChange.mirrored, 0)}), to check the result isn't just "the gate held less of a falling coin".`}
      </p>

      <p style={{ margin: "0 0 12px", fontWeight: 600 }}>{takeaway(r)}</p>

      <div className="stats bt-stats" style={{ gridTemplateColumns: "repeat(3, 1fr)", margin: "0 0 12px" }}>
        <div className="stat">
          <label>Hours over the risk budget</label>
          <div className="v num">
            <span style={{ color: "var(--green)" }}>{b.gate.hourlyBreaches}</span> <span className="muted small">vs</span> <span style={{ color: "var(--amber)" }}>{b.none.hourlyBreaches}</span>
          </div>
          <div className="s" title={`of ${b.gate.hours} hours; ${range(r.ci.gateVsNone)}`}>
            gate vs no gate, of {b.gate.hours} h ({pct0(-r.ci.gateVsNone.point)})
          </div>
        </div>
        <div className="stat">
          <label>Same trading volume, no model</label>
          <div className="v num" style={{ color: "var(--blue)" }}>
            {b.matched.hourlyBreaches}
          </div>
          <div className="s" title={range(r.ci.gateVsMatched)}>
            hours over budget (gate {pct0(-r.ci.gateVsMatched.point)} vs this)
          </div>
        </div>
        <div className="stat">
          <label>Final value</label>
          <div className="v num">
            <span style={{ color: "var(--green)" }}>{usd(b.gate.finalUsd)}</span> <span className="muted small">vs</span> <span style={{ color: "var(--blue)" }}>{usd(b.matched.finalUsd)}</span>
          </div>
          <div className="s">gate vs same volume, no model (no gate {usd(b.none.finalUsd)})</div>
        </div>
      </div>

      <div className="scroll"><table className="tbl small" style={{ width: "100%", minWidth: 560 }}>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }} />
            <th className="num">Hours over budget</th>
            <th className="num">Trades over budget</th>
            <th className="num">Final value</th>
            <th className="num">Worst drawdown</th>
            <th className="num">Volume traded</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map(({ k, label, note }) => (
            <tr key={k} style={k === "gate" ? { color: "var(--text)", fontWeight: 600 } : undefined}>
              <td>
                {label}
                {note && <span className="faint" style={{ fontWeight: 400 }}> · {k === "matched" ? `every trade runs at ${pct0(r.matchedFill)}` : note}</span>}
              </td>
              <td className="num">{b[k].hourlyBreaches}</td>
              <td className="num">{b[k].tradeBreaches}</td>
              <td className="num">{usd(b[k].finalUsd)}</td>
              <td className="num">{pc(b[k].maxDrawdown)}</td>
              <td className="num">${Math.round(b[k].turnover).toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      <p className="small muted" style={{ margin: "6px 0 0" }}>
        At the same trading volume, the gate has {pct0(r.ci.gateVsMatched.point)} fewer hours over budget ({range(r.ci.gateVsMatched)}).{" "}
        {r.ci.gateVsMatched.lo > 0
          ? "So the cut comes from trimming the riskiest trades, not just from trading less."
          : "The range includes zero: with this agent the gate rarely bites, so there is no clear evidence either way."}
      </p>
      <p className="small faint" style={{ margin: "4px 0 0" }}>
        Previous rule (v1, which also trimmed sells and never ran a trade in full): {b.v1.hourlyBreaches} hours over budget, {b.v1.tradeBreaches} trades over budget, final {usd(b.v1.finalUsd)}.
      </p>

      <div className="small muted" style={{ margin: "14px 0 6px" }}>
        Does it hold in each month? Three 30-day windows, each a fresh ${rep.params.startUsd} book.
      </div>
      <div className="scroll"><table className="tbl small" style={{ width: "100%", minWidth: 560 }}>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }}>Window</th>
            <th className="num">Hours over budget: gate</th>
            <th className="num">no gate</th>
            <th className="num">same volume</th>
            <th className="num">Final: gate</th>
            <th className="num">same volume</th>
          </tr>
        </thead>
        <tbody>
          {r.windows.map((w) => (
            <tr key={w.from}>
              <td>
                {day(w.from)} – {day(w.to)}
              </td>
              <td className="num">{w.books.gate.hourlyBreaches}</td>
              <td className="num">{w.books.none.hourlyBreaches}</td>
              <td className="num">{w.books.matched.hourlyBreaches}</td>
              <td className="num">{usd(w.books.gate.finalUsd)}</td>
              <td className="num">{usd(w.books.matched.finalUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table></div>

      <div style={{ marginTop: 12 }}>
        <Curves run={r} />
      </div>

      <div className="small muted" style={{ margin: "12px 0 6px" }}>
        Is the Quant calibrated? Of the proposals it gave each forecast, how many really stayed within budget (whole trade, read from 5-minute lows). {r.decisions} proposals: {r.approved} ran in full, {r.trimmed} at a reduced size, {r.blocked} blocked.
      </div>
      <div className="scroll"><table className="tbl small" style={{ width: "100%", minWidth: 560 }}>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }}>Quant's forecast</th>
            <th className="num">Proposals</th>
            <th className="num">Mean forecast</th>
            <th className="num">Stayed within</th>
          </tr>
        </thead>
        <tbody>
          {r.calibration
            .filter((c) => c.n > 0)
            .map((c) => (
              <tr key={c.lo}>
                <td className="num">
                  {pc(c.lo, 0)}–{pc(c.hi, 0)}
                </td>
                <td className="num">{c.n}</td>
                <td className="num">{pc(c.meanP)}</td>
                <td className="num">{pc(c.freq)}</td>
              </tr>
            ))}
        </tbody>
      </table></div>
      {rep.llm && rep.llm.n > 0 && (
        <p className="small muted" style={{ marginTop: 10 }}>
          Claude Analyst on {rep.llm.n} anonymised decisions (price rebased to 1.00, no dates): Brier {rep.llm.brierAnalyst.toFixed(3)} vs the Quant's {rep.llm.brierQuant.toFixed(3)} on the same sample (lower is better; about a tie).
        </p>
      )}
      <p className="small faint" style={{ marginTop: 8 }}>
        How to read this. "Hours over budget" checks every hour, traded or not: would the whole vault have lost more than {pc(rep.params.maxDrawdown, 0)} within the next hour? "Trades over budget" counts the same only in hours where a trade
        ran. The gate is the deployed rule: a buy runs only when the Quant's chance p of staying within budget is above θ = {pc(rep.params.thetaBps / 1e4, 0)}, at size (p − θ)/({pc(rep.params.fullSizeBps / 1e4, 0)} − θ), in full from{" "}
        {pc(rep.params.fullSizeBps / 1e4, 0)}; a sell only lowers the risk, so it always runs in full. The gate therefore also trades less; the same-volume baseline fills every trade at the
        gate's average fill ({pct0(r.matchedFill)}) without any model, which is the fair comparison for final value. The 90% range is a block bootstrap over days (500 resamples). Brier {r.brierQuant.toFixed(3)} for the Quant over all
        proposals (squared error of the forecast; lower is better). Fees 0.3% per trade; no slippage model. Simulated from public data, no chain calls.
      </p>
    </div>
  );
}
