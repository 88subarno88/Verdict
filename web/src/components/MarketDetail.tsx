import { id as keccakText } from "ethers";
import { State, type MarketView } from "../lib/chain";
import { CONFIG, isHouse, links, nameOf } from "../lib/config";
import { byMarket, type Entry } from "../lib/hcs";
import { liveP, shareFor, verdictOf } from "../lib/explain";
import { payoutFor } from "../lib/payout";
import { amountIn, duration, hbar, pct } from "../lib/format";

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
  if (role === "guest") return <span className="tag">{short ? "team" : "team test wallet"}</span>;
  if (role === "whale") return <span className="tag" style={{ color: "var(--red)", borderColor: "rgba(242,109,109,0.4)" }}>attack demo</span>;
  if (model) return <span className="tag llm">{short ? "" : "Claude "}{cap(String(model))}</span>;
  if (role) return <span className="tag llm">Claude</span>;
  return <span className="tag">human</span>;
}

/** Recompute the proposal's hash in the browser and compare with the one stored on-chain. */
function verified(p: Entry | undefined, m: MarketView): boolean | null {
  if (!p) return null;
  const { side, amount, reason, by, venue } = p.msg as Record<string, unknown>;
  const extra = venue && venue !== "hedera" ? { venue } : {};
  return keccakText(JSON.stringify({ side, amount: String(amount), reason, by, ...extra })) === m.actionHash;
}

function Phases({ m, now }: { m: MarketView; now: number }) {
  const opened = m.closesAt - m.policy.forecastWindow;
  const refunded = m.state === State.Refunded;
  const resolved = m.state === State.Resolved;
  const decided = m.state !== State.Open && !refunded;
  const measuring = m.measureFrom > 0 && !resolved;
  const left = Math.max(0, m.measureFrom + m.policy.horizon - now);
  const items: { label: string; cls: string }[] = [
    { label: "Proposed", cls: "done" },
    {
      label: m.state === State.Open ? (now < m.closesAt ? `Forecasting · ${Math.max(0, Math.ceil(m.closesAt - now))}s` : "Closing…") : "Forecasts in",
      cls: m.state === State.Open ? "now" : "done",
    },
    {
      label: refunded ? "No quorum · refunded" : decided ? (m.approved ? "Approved" : "Blocked") : "Decision",
      cls: refunded ? "fail" : decided ? (m.approved ? "done" : "fail") : "",
    },
    {
      label: !decided ? "Execute" : !m.approved ? "Not traded" : m.executed ? "Executed" : resolved ? "Not executed" : "Execute",
      cls: !decided || !m.approved ? "" : m.executed ? "done" : m.state === State.Approved ? "now" : "",
    },
    {
      label: measuring
        ? `Measuring · ${duration(left)} left`
        : resolved
          ? m.approved
            ? m.outcome.withinBudget
              ? "Within budget"
              : "Breached"
            : m.outcome.withinBudget
              ? "Would've been safe"
              : "Would've breached"
          : "Resolve",
      cls: resolved ? (m.outcome.withinBudget === m.approved ? "done" : "fail") : measuring ? "now" : "",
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
      {m.forecasts.some((f) => !isHouse(f.forecaster)) && <NaiveP m={m} P={P} />}
    </div>
  );
}

/**
 * What a plain prediction market (P weighted by stake alone) would have said.
 * The gap to the real P is what calibration weights and the influence cap buy.
 */
function NaiveP({ m, P }: { m: MarketView; P: number }) {
  const total = m.forecasts.reduce((a, f) => a + f.stake, 0n);
  if (total === 0n) return null;
  const naive = Number(m.forecasts.reduce((a, f) => a + f.stake * BigInt(f.pBps), 0n) / total);
  const naiveShare = shareFor(m, naive);
  const realShare = shareFor(m, P);
  const naiveSize = (m.maxAmountIn * BigInt(Math.round(naiveShare * 10_000))) / 10_000n;
  const realSize = (m.maxAmountIn * BigInt(Math.round(realShare * 10_000))) / 10_000n;
  const fmt = (x: bigint) => amountIn(m, x);
  return (
    <div className="note" style={{ marginTop: 10 }}>
      Weighted by stake alone (no track-record weights, no influence cap, no newcomer cap), P would be <b className="num">{pct(naive)}</b>
      {naiveShare > 0 ? (
        <>
          {" "}
          and the trade would run at <b className="neg num">{fmt(naiveSize)}</b>
        </>
      ) : (
        <> and the trade would be blocked</>
      )}
      {realShare > 0 ? (
        <>
          ; Verdict's P gives <b className="num">{fmt(realSize)}</b>.
        </>
      ) : (
        <>; Verdict blocks it.</>
      )}
    </div>
  );
}

export function MarketDetail({ m, entries, me, now, gauge = true }: { m: MarketView; entries: Entry[]; me: string | null; now: number; gauge?: boolean }) {
  const h = byMarket(entries, m);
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
            <b style={{ color: "var(--text)" }}>{by === "strategist" ? "Strategist" : by === "manual" ? "Operator" : by === "attack-demo" ? "Attacker" : by === "agent-kit" ? "Agent (Agent Kit plugin)" : by || "Proposal"}</b>
            {by === "attack-demo" && <span className="tag" style={{ color: "var(--red)", borderColor: "rgba(242,109,109,0.4)" }}>attack demo: injected reason</span>}
            {h.proposal?.msg.model ? <span className="tag llm">Claude {cap(String(h.proposal.msg.model))}</span> : by === "manual" ? <span className="tag">manual</span> : null}
            {ver === true && <span className="verified" title="keccak256 of the HCS text equals the actionHash stored on-chain">✓ text matches on-chain hash</span>}
            {ver === false && <span className="unverified">✗ text does not match the on-chain hash</span>}
          </div>
          <p>{h.proposal ? String(h.proposal.msg.reason) : <span className="faint">Proposal text not on HCS yet…</span>}</p>
        </div>
      </div>

      <Phases m={m} now={now} />
      {gauge && <Gauge m={m} />}

      {m.forecasts.length > 0 && (
        <div className="scroll">
        <table className="fc">
          <thead>
            <tr>
              <th>Forecaster</th>
              <th className="r">p</th>
              <th className="r">Stake</th>
              <th className="r" title="Track-record weight from the ForecasterRegistry at forecast time">Weight</th>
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
                      {f.newcomer && <span className="tag" title="No track record yet: newcomers together count for a capped share of P">new</span>}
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
        </div>
      )}

      <ol className="steps">
        {v.steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>

      <div className="links">
        {h.proposal?.msg.tx ? <a href={links.tx(String(h.proposal.msg.tx))} target="_blank" rel="noreferrer">proposal tx</a> : null}
        {h.proposal ? <a href={links.message(h.proposal.seq, h.proposal.topicId)} target="_blank" rel="noreferrer">proposal on HCS</a> : null}
        {h.decision?.msg.tx ? <a href={links.tx(String(h.decision.msg.tx))} target="_blank" rel="noreferrer">decision tx</a> : null}
        {h.exec?.msg.tx ? <a href={links.tx(String(h.exec.msg.tx))} target="_blank" rel="noreferrer">swap tx</a> : null}
        {h.resolve?.msg.tx ? <a href={links.tx(String(h.resolve.msg.tx))} target="_blank" rel="noreferrer">resolve tx</a> : null}
        {m.outcome.hcsSeqTo > 0 && (
          <a href={links.topic(m.topicId)} target="_blank" rel="noreferrer">
            price samples HCS #{m.outcome.hcsSeqFrom}–{m.outcome.hcsSeqTo}
          </a>
        )}
        <span className="faint">{m.version === 1 ? "v1 market (history) · " : ""}P computed on-chain · reasons from HCS</span>
      </div>
    </div>
  );
}
