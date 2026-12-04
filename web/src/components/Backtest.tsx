import { useEffect, useState } from "react";

type Book = { finalUsd: number; maxDrawdown: number; breaches: number; trades: number };
type Run = {
  decisions: number;
  approved: number;
  trimmed: number;
  blocked: number;
  breachRateFull: number;
  breachRateExecuted: number;
  saved: number;
  missed: number;
  brierQuant: number;
  gated: Book;
  ungated: Book;
  calibration: { lo: number; hi: number; n: number; meanP: number; freq: number }[];
  curves: { gated: [number, number][]; ungated: [number, number][] };
};
type Report = {
  at: string;
  data: { source: string; from: number; to: number; candles: number };
  params: { thetaBps: number; maxDrawdown: number; horizonSec: number; startUsd: number; startExposure: number };
  sane: Run;
  reckless: Run;
  llm: { n: number; brierAnalyst: number; brierQuant: number; breachRate: number } | null;
};

const W = 760;
const H = 190;
const PAD = { l: 44, r: 12, t: 10, b: 22 };
const AGENTS = {
  reckless: "Reckless agent",
  sane: "Sane agent",
} as const;

function Curves({ run }: { run: Run }) {
  const g = run.curves.gated;
  const u = run.curves.ungated;
  if (g.length < 2) return null;
  const t0 = g[0][0];
  const t1 = g.at(-1)![0];
  const vs = [...g, ...u].map((p) => p[1]);
  const lo = Math.min(...vs) * 0.97;
  const hi = Math.max(...vs) * 1.03;
  const x = (t: number) => PAD.l + ((t - t0) / (t1 - t0)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + (1 - (v - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
  const path = (c: [number, number][]) => c.map(([t, v], i) => `${i ? "L" : "M"}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const ticksY = [0, 0.33, 0.66, 1].map((f) => lo + f * (hi - lo));
  const ticksX = [0, 0.25, 0.5, 0.75, 1].map((f) => t0 + f * (t1 - t0));
  return (
    <div className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Vault value over the backtest, gated vs ungated">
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
        <path d={path(u)} fill="none" stroke="var(--amber)" strokeWidth="1.4" strokeLinejoin="round" opacity="0.85" />
        <path d={path(g)} fill="none" stroke="var(--green)" strokeWidth="1.8" strokeLinejoin="round" />
      </svg>
      <div className="legend">
        <span>
          <i style={{ background: "var(--green)" }} />
          gated by Verdict
        </span>
        <span>
          <i style={{ background: "var(--amber)" }} />
          every proposal runs (no gate)
        </span>
      </div>
    </div>
  );
}

const usd = (v: number) => `$${v.toFixed(2)}`;
const pc = (v: number, d = 1) => `${(v * 100).toFixed(d)}%`;

export function Backtest() {
  const [rep, setRep] = useState<Report | null>(null);
  const [err, setErr] = useState(false);
  const [agent, setAgent] = useState<keyof typeof AGENTS>("reckless");
  useEffect(() => {
    fetch("./sim.json")
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then(setRep)
      .catch(() => setErr(true));
  }, []);

  if (err) return <div className="empty small">No backtest published yet (run npm run simulate).</div>;
  if (!rep) return <div className="skeleton" style={{ height: 160 }} />;
  const r = rep[agent];
  const days = Math.round((rep.data.to - rep.data.from) / 86400);
  const passed = r.approved + r.trimmed;
  const rows: [string, string, string][] = [
    ["Final value", usd(r.gated.finalUsd), usd(r.ungated.finalUsd)],
    ["Worst drawdown", pc(r.gated.maxDrawdown), pc(r.ungated.maxDrawdown)],
    ["Trades that broke the 1h budget", String(r.gated.breaches), String(r.ungated.breaches)],
  ];

  return (
    <div>
      <div style={{ display: "flex", gap: 6, justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
        <span className="small muted">
          {days} days of real HBAR prices ({rep.data.source}), one proposal check per hour, ${rep.params.startUsd} start at {pc(rep.params.startExposure, 0)} HBAR. Same policy as live: θ{" "}
          {pc(rep.params.thetaBps / 1e4, 0)}, max drawdown {pc(rep.params.maxDrawdown, 0)} over {rep.params.horizonSec / 3600}h. Quant only, on data up to each moment.
        </span>
        <div style={{ display: "flex", gap: 6 }}>
          {(Object.keys(AGENTS) as (keyof typeof AGENTS)[]).map((k) => (
            <button key={k} className="btn small" aria-pressed={k === agent} style={k === agent ? { borderColor: "var(--faint)", color: "var(--text)" } : { color: "var(--muted)" }} onClick={() => setAgent(k)}>
              {AGENTS[k]}
            </button>
          ))}
        </div>
      </div>
      <p className="small muted" style={{ margin: "0 0 8px" }}>
        {agent === "reckless"
          ? "A reckless or compromised agent: chases momentum with big swings, up to 95% HBAR."
          : "Follows the live Strategist's mandate: 25–60% HBAR, leaning with the 6h trend."}
      </p>
      <Curves run={r} />

      <table className="tbl small" style={{ width: "100%", marginTop: 10 }}>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }} />
            <th className="num">Gated</th>
            <th className="num">No gate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([k, a, b]) => (
            <tr key={k}>
              <td>{k}</td>
              <td className="num">{a}</td>
              <td className="num">{b}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="stats bt-stats" style={{ gridTemplateColumns: "repeat(3, 1fr)", margin: "12px 0" }}>
        <div className="stat">
          <label>Proposals</label>
          <div className="v num">{r.decisions}</div>
          <div className="s">
            {passed} passed (sized) · {r.blocked} blocked
          </div>
        </div>
        <div className="stat">
          <label>Money saved</label>
          <div className="v num" style={{ color: "var(--green)" }}>
            {usd(r.saved)}
          </div>
          <div className="s">losses the blocked or trimmed part would have made</div>
        </div>
        <div className="stat">
          <label>Money missed</label>
          <div className="v num" style={{ color: "var(--amber)" }}>
            {usd(r.missed)}
          </div>
          <div className="s">gains it would have made</div>
        </div>
      </div>

      <div className="small muted" style={{ marginBottom: 6 }}>
        Is the Quant calibrated? Of the proposals it gave each p, how many really stayed within budget (whole trade, read from 5-minute lows). Brier {r.brierQuant.toFixed(3)}.
      </div>
      <table className="tbl small" style={{ width: "100%" }}>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }}>Quant's p</th>
            <th className="num">Proposals</th>
            <th className="num">Mean p</th>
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
      </table>
      {rep.llm && rep.llm.n > 0 && (
        <p className="small muted" style={{ marginTop: 10 }}>
          Claude Analyst on {rep.llm.n} anonymised decisions (price rebased to 1.00, no dates): Brier {rep.llm.brierAnalyst.toFixed(3)} vs the Quant's {rep.llm.brierQuant.toFixed(3)} on the same sample.
        </p>
      )}
      <p className="small faint" style={{ marginTop: 8 }}>
        The gate costs upside as well as saving losses; both are shown. Fees 0.3% per trade; no slippage model. Simulated from public data, no chain calls.
      </p>
    </div>
  );
}
