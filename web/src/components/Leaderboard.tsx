import type { ForecasterStats, MarketView } from "../lib/chain";
import { CONFIG, links, nameOf } from "../lib/config";
import { payoutFor } from "../lib/payout";
import { hbar, pct } from "../lib/format";
import { colorOf, ModelTag } from "./MarketDetail";

/** Calibration weights (on-chain registry), accuracy and net result per forecaster. */
export function Leaderboard({ forecasters, markets, me }: { forecasters: ForecasterStats[]; markets: MarketView[]; me: string | null }) {
  const pnl = new Map<string, bigint>();
  for (const m of markets)
    for (const f of m.forecasts) {
      const pay = payoutFor(m, f);
      if (pay !== null) pnl.set(f.forecaster, (pnl.get(f.forecaster) ?? 0n) + pay - f.stake);
    }
  const rows = [...forecasters].sort((a, b) => b.weightBps - a.weightBps);

  return (
    <section className="panel" aria-labelledby="lb-h">
      <div className="panel-h">
        <h3 id="lb-h">Forecasters</h3>
        <a className="small" href={links.contract(CONFIG.registry)} target="_blank" rel="noreferrer">
          registry
        </a>
      </div>
      <div className="panel-b">
        <table className="lb">
          <thead>
            <tr>
              <th>Who</th>
              <th className="r" title="Track-record weight: multiplies stake when P is aggregated">Weight</th>
              <th className="r" title="Mean Brier score over resolved markets (lower is better)">Brier</th>
              <th className="r" title="Net HBAR over settled markets">Net</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((f) => {
              const net = pnl.get(f.address);
              return (
                <tr key={f.address}>
                  <td>
                    <div className="fname" style={{ fontWeight: 500 }}>
                      <span className="swatch" style={{ background: colorOf(f.address) }} />
                      {nameOf(f.address, me)}
                      <ModelTag
                        addr={f.address}
                        model={CONFIG.house[f.address] && !["quant", "whale", "guest"].includes(CONFIG.house[f.address]) ? "haiku" : undefined}
                        short
                      />
                      {f.newcomer && <span className="tag">new</span>}
                    </div>
                    <div className="wbar" aria-hidden>
                      <div style={{ width: `${f.weightBps / 100}%`, background: colorOf(f.address) }} />
                    </div>
                  </td>
                  <td className="r num">{pct(f.weightBps, 0)}</td>
                  <td className="r num">{f.resolved ? (f.meanBrierBps / 10_000).toFixed(3) : "—"}</td>
                  <td className={`r num ${net === undefined ? "" : net >= 0n ? "pos" : "neg"}`}>
                    {net === undefined ? "—" : `${net >= 0n ? "+" : ""}${hbar(net, 2)}`}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="small faint" style={{ margin: "10px 0 0" }}>
          Weight starts at 50% and moves with how much better (or worse) each forecast scored than the market consensus, weighted by stake. Copying the consensus earns
          nothing; dust bets barely count. Until a wallet has 30 HBAR of resolved forecasts, all newcomers together hold at most a fixed share of P. Net includes the v1 markets.
        </p>
      </div>
    </section>
  );
}
