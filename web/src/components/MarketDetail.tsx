import { id as keccakText } from "ethers";
import { State, type MarketView } from "../lib/chain";
import { CONFIG, links, nameOf } from "../lib/config";
import { byMarket, type Entry } from "../lib/hcs";
import { liveP, verdictOf } from "../lib/explain";
import { payoutFor } from "../lib/payout";
import { duration, hbar, pct } from "../lib/format";

const COLORS: Record<string, string> = {
  quant: "var(--blue)",
  analyst: "var(--violet)",
  contrarian: "var(--amber)",
  whale: "var(--red)",
};

export const colorOf = (addr: string) => COLORS[CONFIG.house[addr] ?? ""] ?? "var(--green)";

/** "maths, no LLM" / "Claude Haiku" / "human" tag for a forecaster. */
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

export function ModelTag({ addr, model, short }: { addr: string; model?: unknown; short?: boolean }) {
  const role = CONFIG.house[addr];
  if (role === "quant") return <span className="tag">{short ? "no LLM" : "maths · no LLM"}</span>;
  if (model) return <span className="tag llm">{short ? "" : "Claude "}{cap(String(model))}</span>;
  if (role) return <span className="tag llm">Claude</span>;
  return <span className="tag">human</span>;
}

/** Recompute the proposal's hash in the browser and compare with the one stored on-chain. */
function verified(p: Entry | undefined, m: MarketView): boolean | null {
  if (!p) return null;
  const { side, amount, reason, by } = p.msg as Record<string, unknown>;
  return keccakText(JSON.stringify({ side, amount: String(amount), reason, by })) === m.actionHash;
}

function Phases({ m, now }: { m: MarketView; now: number }) {
  const opened = m.closesAt - m.policy.forecastWindow;
  const refunded = m.state === State.Refunded;
  const resolved = m.state === State.Resolved;
  const items: { label: string; cls: string }[] = [
    { label: "Proposed", cls: "done" },
    {
      label: m.state === State.Open ? (now < m.closesAt ? `Forecasting · ${Math.max(0, Math.ceil(m.closesAt - now))}s` : "Closing…") : "Forecasts in",
      cls: m.state === State.Open ? "now" : "done",
    },
    {
      label: refunded ? "Blocked · refunded" : m.state >= State.Approved ? "Approved" : "Decision",
      cls: refunded ? "fail" : m.state >= State.Approved ? "done" : "",
    },
    {
      label: m.state >= State.Executed && !refunded ? "Executed" : "Execute",
      cls: refunded ? "" : m.state >= State.Executed ? "done" : m.state === State.Approved ? "now" : "",
    },
    {
      label:
        m.state === State.Executed
          ? `Measuring · ${duration(Math.max(0, m.executedAt + m.policy.horizon - now))} left`
          : resolved
            ? m.outcome.withinBudget
              ? "Within budget"
              : "Breached"
            : "Resolve",
      cls: resolved ? (m.outcome.withinBudget ? "done" : "fail") : m.state === State.Executed ? "now" : "",
    },
  ];
  return (
    <div className="phases" aria-label={`Opened ${new Date(opened * 1000).toLocaleTimeString()}`}>
      {items.map((it, i) => (
        <div key={i} className={`phase ${it.cls}`}>
          <div className="bar" />
          <div className="lbl">{it.label}</div>
        </div>
      ))}
    </div>
  );
}

function Gauge({ m }: { m: MarketView }) {
  const P = m.state === State.Open ? liveP(m) : m.probBps;
  const theta = m.policy.thresholdBps;
  const ok = P > theta;
  return (
    <div className="gauge">
      <div className="gauge-top">
        <div>
          <span className="muted small">Weighted P(stays within {pct(m.policy.maxDrawdownBps, 0)} over {duration(m.policy.horizon)})</span>
          <div className={`big num ${m.forecasts.length === 0 ? "faint" : ok ? "pos" : "neg"}`}>{m.forecasts.length ? pct(P) : "—"}</div>
        </div>
        <div className="small muted" style={{ textAlign: "right" }}>
          owner's bar θ <b className="num">{pct(theta, 0)}</b>
          <br />
          {m.forecasts.length} / {m.policy.minForecasters}+ forecasters
        </div>
      </div>
      <div className="track">
        {m.forecasts.length > 0 && (
          <div className="fill" style={{ width: `${P / 100}%`, background: ok ? "rgba(62,207,142,0.32)" : "rgba(242,109,109,0.32)" }} />
        )}
        <div className="theta" style={{ left: `${theta / 100}%` }}>
          <span>θ</span>
        </div>
        {m.forecasts.map((f) => (
          <div key={f.forecaster} className="fdot" title={`${nameOf(f.forecaster)} ${pct(f.pBps)}`} style={{ left: `${f.pBps / 100}%`, background: colorOf(f.forecaster) }} />
        ))}
      </div>
      <div className="scale">
        <span>0% · will breach</span>
        <span>100% · safe</span>
      </div>
    </div>
  );
}

export function MarketDetail({ m, entries, me, now }: { m: MarketView; entries: Entry[]; me: string | null; now: number }) {
  const h = byMarket(entries, m.id);
  const v = verdictOf(m, h);
  const ver = verified(h.proposal, m);
  const by = String(h.proposal?.msg.by ?? "");
  const settled = m.state === State.Resolved || m.state === State.Refunded;

  return (
    <div>
      <div className="proposal">
        <div className={`avatar ${by === "strategist" ? "s" : ""}`}>{by === "strategist" ? "S" : by === "manual" ? "O" : by ? by[0].toUpperCase() : "?"}</div>
        <div className="quote">
          <div className="who">
            <b style={{ color: "var(--text)" }}>{by === "strategist" ? "Strategist" : by === "manual" ? "Operator" : by || "Proposal"}</b>
            {h.proposal?.msg.model ? <span className="tag llm">Claude {cap(String(h.proposal.msg.model))}</span> : by === "manual" ? <span className="tag">manual</span> : null}
            {ver === true && <span className="verified" title="keccak256 of the HCS text equals the actionHash stored on-chain">✓ text matches on-chain hash</span>}
            {ver === false && <span className="unverified">✗ text does not match the on-chain hash</span>}
          </div>
          <p>{h.proposal ? String(h.proposal.msg.reason) : <span className="faint">Proposal text not on HCS yet…</span>}</p>
        </div>
      </div>

      <Phases m={m} now={now} />
      <Gauge m={m} />

      {m.forecasts.length > 0 && (
        <table className="fc">
          <thead>
            <tr>
              <th>Forecaster</th>
              <th className="r">p</th>
              <th className="r">Stake</th>
              <th className="r" title="Calibration weight from the ForecasterRegistry at forecast time">Weight</th>
              {settled && <th className="r">Result</th>}
            </tr>
          </thead>
          <tbody>
            {m.forecasts.map((f) => {
              const msg = h.forecasts.find((e) => String(e.msg.by) === CONFIG.house[f.forecaster]);
              const pay = payoutFor(m, f);
              const pnl = pay === null ? null : pay - f.stake;
              return (
                <tr key={f.forecaster}>
                  <td>
                    <div className="fname">
                      <span className="swatch" style={{ background: colorOf(f.forecaster) }} />
                      <a href={links.account(f.forecaster)} target="_blank" rel="noreferrer" style={{ color: "inherit" }}>
                        {nameOf(f.forecaster, me)}
                      </a>
                      <ModelTag addr={f.forecaster} model={msg?.msg.model} />
                    </div>
                    {msg?.msg.why ? <div className="why">{String(msg.msg.why)}</div> : null}
                  </td>
                  <td className="r num">{pct(f.pBps)}</td>
                  <td className="r num">{hbar(f.stake)}</td>
                  <td className="r num">{pct(f.weightBps, 0)}</td>
                  {settled && (
                    <td className={`r num ${pnl === null ? "" : pnl >= 0n ? "pos" : "neg"}`}>
                      {pnl === null ? "—" : m.state === State.Refunded ? "refunded" : `${pnl >= 0n ? "+" : ""}${hbar(pnl, 3)}`}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <ol className="steps">
        {v.steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>

      <div className="links">
        {h.proposal?.msg.tx ? <a href={links.tx(String(h.proposal.msg.tx))} target="_blank" rel="noreferrer">proposal tx</a> : null}
        {h.decision?.msg.tx ? <a href={links.tx(String(h.decision.msg.tx))} target="_blank" rel="noreferrer">decision tx</a> : null}
        {h.exec?.msg.tx ? <a href={links.tx(String(h.exec.msg.tx))} target="_blank" rel="noreferrer">swap tx</a> : null}
        {h.resolve?.msg.tx ? <a href={links.tx(String(h.resolve.msg.tx))} target="_blank" rel="noreferrer">resolve tx</a> : null}
        {m.outcome.hcsSeqTo > 0 && (
          <a href={links.topic()} target="_blank" rel="noreferrer">
            price samples HCS #{m.outcome.hcsSeqFrom}–{m.outcome.hcsSeqTo}
          </a>
        )}
        <span className="faint">P computed on-chain · reasons from HCS</span>
      </div>
    </div>
  );
}
