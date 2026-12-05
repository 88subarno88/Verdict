import { useMemo, useState } from "react";
import { State, type MarketView } from "../lib/chain";
import type { Entry } from "../lib/hcs";

const W = 760;
const H = 210;
const PAD = { l: 52, r: 12, t: 12, b: 24 };
const WINDOWS = ["Latest market", "6h", "24h", "All"] as const;

/**
 * HBAR/USD from the keeper's HCS price samples: the same numbers resolution
 * uses. Each market's horizon (executed, or blocked and settled on the full
 * hypothetical trade) is shaded by its outcome.
 * Opens on the latest executed market's horizon, where the samples matter.
 */
export function PriceChart({ entries, markets, now }: { entries: Entry[]; markets: MarketView[]; now: number }) {
  const [win, setWin] = useState<(typeof WINDOWS)[number]>("Latest market");
  const all = useMemo(
    () => entries.filter((e) => e.msg.k === "price" && typeof e.msg.usd === "number").map((e) => ({ t: e.at, p: e.msg.usd as number })),
    [entries],
  );
  const latest = markets.find((m) => m.measureFrom > 0);
  let range: [number, number] = [-Infinity, Infinity];
  if (win === "Latest market" && latest) range = [latest.measureFrom - 1800, latest.measureFrom + latest.policy.horizon + 1800];
  else if (win === "6h" || (win === "Latest market" && !latest)) range = [now - 6 * 3600, Infinity];
  else if (win === "24h") range = [now - 24 * 3600, Infinity];
  const pts = all.filter((x) => x.t >= range[0] && x.t <= range[1]);

  const picker = (
    <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginBottom: 4 }}>
      {WINDOWS.map((w) => (
        <button key={w} className="btn small" aria-pressed={w === win} style={w === win ? { borderColor: "var(--faint)", color: "var(--text)" } : { color: "var(--muted)" }} onClick={() => setWin(w)}>
          {w === "Latest market" && latest ? `#${latest.id} horizon` : w}
        </button>
      ))}
    </div>
  );

  if (pts.length < 2) {
    return (
      <div className="chart">
        {picker}
        <div className="empty small">{all.length < 2 ? "Waiting for price samples on HCS…" : "No keeper samples in this window (the keeper was offline). Try another window."}</div>
      </div>
    );
  }

  const t0 = pts[0].t;
  const t1 = Math.max(pts.at(-1)!.t, t0 + 1);
  const lo = Math.min(...pts.map((x) => x.p));
  const hi = Math.max(...pts.map((x) => x.p));
  const padP = (hi - lo) * 0.12 || hi * 0.005;
  const [p0, p1] = [lo - padP, hi + padP];
  const x = (t: number) => PAD.l + ((t - t0) / (t1 - t0)) * (W - PAD.l - PAD.r);
  const y = (p: number) => PAD.t + (1 - (p - p0) / (p1 - p0)) * (H - PAD.t - PAD.b);

  // break the line where the keeper was offline (gaps over 10 minutes)
  let d = "";
  pts.forEach((q, i) => {
    const gap = i > 0 && q.t - pts[i - 1].t > 600;
    d += `${i === 0 || gap ? "M" : "L"}${x(q.t).toFixed(1)},${y(q.p).toFixed(1)}`;
  });

  const ticksY = [0, 0.25, 0.5, 0.75, 1].map((f) => p0 + f * (p1 - p0));
  const dp = Math.min(8, Math.max(4, Math.ceil(-Math.log10((p1 - p0) / 4)) + 1));
  const sameDay = new Date(t0 * 1000).toDateString() === new Date(t1 * 1000).toDateString();
  const tickLabel = (t: number) =>
    new Date(t * 1000).toLocaleString([], sameDay ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const ticksX = [0, 0.25, 0.5, 0.75, 1].map((f) => t0 + f * (t1 - t0));
  // every market with a measured horizon: executed ones, and (v2) blocked ones settled counterfactually
  const executed = markets.filter((m) => m.measureFrom > 0);

  return (
    <div className="chart">
      {picker}
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="HBAR price from HCS samples with market horizons">
        {ticksY.map((p) => (
          <g key={p}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(p)} y2={y(p)} stroke="var(--line)" />
            <text x={PAD.l - 6} y={y(p) + 3} textAnchor="end" fontSize="10" fill="var(--faint)" fontFamily="var(--mono)">
              {p.toFixed(dp)}
            </text>
          </g>
        ))}
        {ticksX.map((t) => (
          <text key={t} x={x(t)} y={H - 6} textAnchor="middle" fontSize="10" fill="var(--faint)">
            {tickLabel(t)}
          </text>
        ))}
        {executed.map((m) => {
          const a = Math.max(m.measureFrom, t0);
          const b = Math.min(m.measureFrom + m.policy.horizon, t1);
          if (b <= t0 || a >= t1) return null;
          const tone =
            m.state === State.Resolved ? (m.outcome.withinBudget ? "var(--green-bg)" : "var(--red-bg)") : m.approved ? "var(--blue-bg)" : "rgba(160,160,160,0.12)";
          return (
            <g key={m.key}>
              <rect x={x(a)} y={PAD.t} width={Math.max(1, x(b) - x(a))} height={H - PAD.t - PAD.b} fill={tone} />
              {m.measureFrom >= t0 && (
                <>
                  <line x1={x(m.measureFrom)} x2={x(m.measureFrom)} y1={PAD.t} y2={H - PAD.b} stroke="var(--faint)" strokeDasharray="3 3" />
                  <text x={x(m.measureFrom) + 4} y={PAD.t + 11} fontSize="10" fill="var(--muted)">
                    {m.label}{m.approved ? "" : " (blocked)"}
                  </text>
                </>
              )}
            </g>
          );
        })}
        <path d={d} fill="none" stroke="var(--text)" strokeWidth="1.6" strokeLinejoin="round" />
        <circle cx={x(pts.at(-1)!.t)} cy={y(pts.at(-1)!.p)} r="3.5" fill="var(--green)" />
      </svg>
      <div className="legend">
        <span>
          <i style={{ background: "var(--text)" }} />
          HBAR/USD, keeper samples on HCS (gaps = keeper offline)
        </span>
        <span>
          <i style={{ background: "var(--green-bg)", border: "1px solid var(--green)" }} />
          horizon (the full trade), within budget
        </span>
        <span>
          <i style={{ background: "var(--red-bg)", border: "1px solid var(--red)" }} />
          breached
        </span>
        <span>
          <i style={{ background: "var(--blue-bg)", border: "1px solid var(--blue)" }} />
          measuring
        </span>
        <span>
          <i style={{ background: "rgba(160,160,160,0.12)", border: "1px solid var(--faint)" }} />
          blocked, measuring the full trade anyway
        </span>
      </div>
    </div>
  );
}
