import { useState } from "react";
import { links } from "../lib/config";
import type { Entry } from "../lib/hcs";
import { ago } from "../lib/format";

/** The Strategist's decisions (proposals and holds), newest first. */
export function AgentFeed({ entries, now }: { entries: Entry[]; now: number }) {
  const items = entries
    .filter((e) => e.msg.k === "strategy" || (e.msg.k === "proposal" && e.msg.by === "strategist"))
    .slice(-8)
    .reverse();
  return (
    <section className="panel" aria-labelledby="ag-h">
      <div className="panel-h">
        <h3 id="ag-h">Strategist log</h3>
        <span className="tag llm">Claude Sonnet</span>
      </div>
      <div className="panel-b">
        {items.length === 0 ? (
          <div className="empty small">No Strategist decisions yet.</div>
        ) : (
          <ul className="feed">
            {items.map((e) => {
              const hold = e.msg.k === "strategy";
              return (
                <li key={`${e.v}-${e.seq}`}>
                  <div className="meta">
                    <span className={`chip ${hold ? "pending" : "open"}`} style={{ fontSize: 11 }}>
                      {hold ? "hold" : `${e.msg.side} ≤ ${e.msg.amount} ${e.msg.side === "sell" ? "HBAR" : "USDC"} · ${e.v === 1 ? "v1 " : ""}#${e.msg.id}`}
                    </span>
                    <span>{ago(e.at, now)}</span>
                    <a href={links.message(e.seq, e.topicId)} target="_blank" rel="noreferrer">
                      HCS #{e.seq}
                    </a>
                  </div>
                  <div>{String(hold ? e.msg.why : e.msg.reason)}</div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

function summary(m: Entry["msg"]): string {
  const id = m.id !== undefined ? `#${m.id} ` : "";
  switch (m.k) {
    case "price":
      return `HBAR $${m.usd} (${m.src})`;
    case "proposal":
      return `${id}${m.by} proposes ${m.side} ≤ ${m.amount}`;
    case "strategy":
      return `strategist holds (HBAR exposure ${m.exposure}%)`;
    case "forecast":
      return `${id}${m.by} p=${(Number(m.p) / 100).toFixed(1)}% stake ${m.stake} HBAR`;
    case "decision":
      if (m.refunded) return `${id}no quorum, refunded (${m.n} forecasts)`;
      return m.expired ? `${id}expired, refunded` : `${id}P=${(Number(m.P) / 100).toFixed(2)}% → ${m.approved ? "approved" : "blocked"}`;
    case "exec":
      return `${id}swap executed (${m.side})`;
    case "resolve":
      return `${id}${m.approved === false ? "blocked trade would have lost" : "drawdown"} ${(Number(m.ddBps) / 100).toFixed(2)}% → ${m.within ? "within budget" : "BREACH"} (${m.samples} samples)`;
    case "backfill":
      return `${id}gap filled from CoinGecko (${(m.pts as unknown[])?.length ?? 0} points)`;
    case "claim":
      return `${id}${m.by} claimed ${(Number(m.tinybar) / 1e8).toFixed(3)} HBAR`;
    default:
      return m.k;
  }
}

/** The raw HCS topic: everything the keeper and agents published. */
export function AuditFeed({ entries, now }: { entries: Entry[]; now: number }) {
  const [prices, setPrices] = useState(false);
  const items = entries
    .filter((e) => prices || e.msg.k !== "price")
    .slice(-40)
    .reverse();
  return (
    <section className="panel" aria-labelledby="au-h">
      <div className="panel-h">
        <h3 id="au-h">HCS audit trail</h3>
        <label className="toggle">
          <input type="checkbox" checked={prices} onChange={(e) => setPrices(e.target.checked)} /> price samples
        </label>
      </div>
      <div className="panel-b">
        <ul className="feed">
          {items.map((e) => (
            <li key={`${e.v}-${e.seq}`}>
              <div className="meta">
                <a href={links.message(e.seq, e.topicId)} target="_blank" rel="noreferrer" className="num">
                  {e.v === 1 ? "v1 " : ""}#{e.seq}
                </a>
                <span className={`kind ${e.msg.k}`}>{e.msg.k}</span>
                <span>{ago(e.at, now)}</span>
              </div>
              <div>{summary(e.msg)}</div>
            </li>
          ))}
        </ul>
        <p className="small faint" style={{ margin: "8px 0 0" }}>
          {entries.length} messages on <a href={links.topic()} target="_blank" rel="noreferrer">topic</a>, read live from the Hedera mirror node.
        </p>
      </div>
    </section>
  );
}
