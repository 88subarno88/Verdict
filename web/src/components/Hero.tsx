import { State, type MarketView } from "../lib/chain";
import { nameOf } from "../lib/config";
import { byMarket, type Entry } from "../lib/hcs";
import { liveP, shareFor, verdictOf } from "../lib/explain";
import { amountIn, clock, duration, pct } from "../lib/format";

const PIN: Record<string, string> = { quant: "#86b2ff", analyst: "#cbb8ff", contrarian: "#f2c26b", whale: "#ff9a88" };

/** Positions pins on lanes so close forecasts don't overlap (pct = 0..100). */
function lanes(xs: number[], gap = 13) {
  const order = xs.map((x, i) => ({ x, i })).sort((a, b) => a.x - b.x);
  const lastX: number[] = [];
  const lane = new Array(xs.length).fill(0);
  for (const { x, i } of order) {
    let l = 0;
    while (lastX[l] !== undefined && x - lastX[l] < gap) l++;
    lastX[l] = x;
    lane[i] = l;
  }
  return lane;
}

const edge = (x: number) => (x < 9 ? "l" : x > 91 ? "r" : "");

/**
 * The verdict meter: the 0-100% scale the market decides on, with the owner's
 * bar θ, where the trade reaches full size, each forecaster's p and the weighted P.
 */
function Meter({ m, P }: { m: MarketView; P: number }) {
  const thV = m.policy.thresholdBps / 100;
  const fullV = Math.min(100, m.policy.fullSizeBps / 100);
  const fs = m.forecasts;
  // zoom to the part of the scale where this market is decided (always showing θ), so close forecasts separate
  const low = Math.min(thV, P / 100 || thV, ...fs.map((f) => f.pBps / 100));
  const lo = Math.max(0, Math.min(50, Math.floor((low - 10) / 10) * 10));
  const at = (v: number) => ((v - lo) / (100 - lo)) * 100;
  const th = at(thV);
  const full = at(fullV);
  const xs = fs.map((f) => at(f.pBps / 100));
  const ln = lanes(xs);
  const nLanes = fs.length ? Math.max(...ln) + 1 : 0;
  const derisk = m.sell && m.policy.derisk;
  return (
    <div className="meter" role="img" aria-label={`Weighted P ${pct(P)} against the owner's bar ${pct(m.policy.thresholdBps, 0)}`}>
      <div className="pins" style={{ height: fs.length ? 18 + nLanes * 40 : 8 }}>
        {fs.map((f, i) => {
          const role = nameOf(f.forecaster);
          const color = PIN[role.toLowerCase()] ?? "#7ee2b0";
          return (
            <div key={f.forecaster} className={`pin ${edge(xs[i])}`} style={{ left: `${xs[i]}%`, bottom: 10 + ln[i] * 40, color }}>
              <b>{(f.pBps / 100).toFixed(f.pBps % 100 ? 1 : 0)}%</b>
              <span style={{ color: "var(--band-ink)" }}>{role}</span>
              <i />
            </div>
          );
        })}
      </div>
      <div className="rail">
        <div className="z no" style={{ width: `${th}%` }}>
          <span>{derisk ? "sells pass with quorum" : "blocked"}</span>
        </div>
        <div className="z sized" style={{ width: `${full - th}%` }}>
          <span>runs, sized</span>
        </div>
        {fullV < 100 && (
          <div className="z full" style={{ width: `${100 - full}%` }}>
            <span>full</span>
          </div>
        )}
        <div className="fdots">
          {fs.map((f, i) => (
            <i key={f.forecaster} style={{ left: `${xs[i]}%`, background: PIN[nameOf(f.forecaster).toLowerCase()] ?? "#7ee2b0" }} />
          ))}
        </div>
      </div>
      <div className="axis">
        <span style={{ left: 0 }}>{lo}%</span>
        <span style={{ left: `${th}%` }}>θ {thV.toFixed(0)}%</span>
        {fullV < 100 && <span style={{ left: `${full}%` }}>{fullV.toFixed(0)}%</span>}
        {fullV >= 100 && <span className="end" style={{ left: "100%" }}>100%</span>}
      </div>
      {fs.length > 0 ? (
        <div className="pmark">
          <div className={`arrow ${edge(at(P / 100))}`} style={{ left: `${at(P / 100)}%` }}>
            <b>P {pct(P)}</b>
          </div>
        </div>
      ) : (
        <div className="wait">Waiting for the first forecast. The Quant usually answers within a minute.</div>
      )}
    </div>
  );
}

const who = (by: string) =>
  by === "strategist" ? "The Strategist (Claude)" : by === "manual" ? "The operator" : by === "agent-kit" ? "An agent via the Agent Kit plugin" : by === "attack-demo" ? "An attacker (demo)" : by || "A proposer";

export function Hero({ m, entries, now }: { m: MarketView | null; entries: Entry[]; now: number }) {
  if (!m)
    return (
      <div className="hero">
        <div>
          <div className="skeleton" style={{ width: 160 }} />
          <h2>Loading the latest market…</h2>
        </div>
        <div className="skeleton" style={{ height: 34 }} />
      </div>
    );
  const h = byMarket(entries, m);
  const v = verdictOf(m, h);
  const open = m.state === State.Open;
  const P = open ? liveP(m) : m.probBps;
  const left = Math.max(0, m.closesAt - now);
  const share = shareFor(m, P);
  const by = String(h.proposal?.msg.by ?? "");
  const reason = h.proposal ? String(h.proposal.msg.reason) : "";
  const sized = (m.maxAmountIn * BigInt(Math.round(share * 10_000))) / 10_000n;

  let say: string;
  if (open)
    say =
      m.forecasts.length === 0
        ? "Forecasters are pricing it now."
        : share > 0 && m.forecasts.length >= m.policy.minForecasters
          ? `If it closed now it would run at ${amountIn(m, sized)}.`
          : `If it closed now it would be blocked.`;
  else if (m.state === State.Refunded) say = "Not enough forecasters took part, so every stake went back.";
  else if (!m.approved)
    say =
      m.state === State.Resolved
        ? `Blocked. The full trade would have ${m.outcome.withinBudget ? "stayed inside" : "broken"} the ${pct(m.policy.maxDrawdownBps, 0)} loss limit.`
        : `Blocked below the owner's bar. It is still settled ${clock(m.closesAt + m.policy.horizon)}, as if it had run.`;
  else if (m.state === State.Resolved)
    say = `Approved at ${amountIn(m, m.amountIn)}, and the vault ${m.outcome.withinBudget ? "stayed inside" : "broke"} its ${pct(m.policy.maxDrawdownBps, 0)} loss limit.`;
  else say = `Approved at ${amountIn(m, m.amountIn)}${m.executed ? " and swapped" : ""}. Settles ${clock(m.closesAt + m.policy.horizon)}.`;

  return (
    <div className="hero">
      <div>
        <div className="kicker">
          <span>
            Market {m.label}
            {m.version === 1 ? " (v1)" : ""}
          </span>
          {open && left > 0 ? (
            <span className="tick open">
              Forecasting <span className="num">{Math.floor(left / 60)}:{String(Math.floor(left % 60)).padStart(2, "0")}</span>
            </span>
          ) : (
            <span className={`tick ${v.tone}`}>{v.label}</span>
          )}
          {!open && m.state !== State.Resolved && m.measureFrom > 0 && (
            <span className="small">settles in {duration(Math.max(0, m.measureFrom + m.policy.horizon - now))}</span>
          )}
        </div>
        <h2>
          {m.sell ? "Sell" : "Buy HBAR with"} up to {amountIn(m, m.maxAmountIn)}
        </h2>
        <p className="say">{say}</p>
        {reason && (
          <p className="reason">
            {who(by)}: “{reason.length > 170 ? reason.slice(0, 169) + "…" : reason}”
          </p>
        )}
      </div>
      <Meter m={m} P={P} />
    </div>
  );
}
