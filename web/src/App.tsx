import { useEffect, useState } from "react";
import { useNow, useVerdict } from "./lib/useVerdict";
import { State, type MarketView } from "./lib/chain";
import { CONFIG, links } from "./lib/config";
import { byMarket } from "./lib/hcs";
import { liveP, verdictOf } from "./lib/explain";
import { ago, amountIn, clock, duration, hbar, pct, usdc } from "./lib/format";
import { MarketDetail } from "./components/MarketDetail";
import { PriceChart } from "./components/PriceChart";
import { BetPanel } from "./components/BetPanel";
import { Leaderboard } from "./components/Leaderboard";
import { AgentFeed, AuditFeed } from "./components/Feeds";
import { Backtest } from "./components/Backtest";

function Logo() {
  return (
    <div className="logo" aria-hidden>
      <svg width="18" height="18" viewBox="0 0 24 24">
        <path d="M4 12.5l5 5L20 6" stroke="var(--green)" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function DecisionRow({ m, entries, me, now }: { m: MarketView; entries: ReturnType<typeof useVerdict>["entries"]; me: string | null; now: number }) {
  const [open, setOpen] = useState(false);
  const v = verdictOf(m, byMarket(entries, m.id));
  const P = m.state === State.Open ? liveP(m) : m.probBps;
  const sized = m.amountIn > 0n ? ` → ${amountIn(m, m.amountIn)}` : "";
  return (
    <>
      <button className="drow" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="id">#{m.id}</span>
        <span className="t">
          <b>{m.sell ? "Sell" : "Buy"}</b> ≤ {amountIn(m, m.maxAmountIn)}
          <span className="muted">{sized}</span>
          <span className="faint small hide-sm"> · {clock(m.closesAt - m.policy.forecastWindow)}</span>
        </span>
        <span className="num hide-sm">{m.forecasts.length ? pct(P) : "—"}</span>
        <span className={`chip ${v.tone}`}>{v.label}</span>
        <span className="caret">›</span>
      </button>
      {open && (
        <div className="dbody">
          <MarketDetail m={m} entries={entries} me={me} now={now} />
        </div>
      )}
    </>
  );
}

export default function App() {
  const d = useVerdict();
  const now = useNow();
  const [me, setMe] = useState<string | null>(null);

  useEffect(() => {
    window.ethereum?.on?.("accountsChanged", (a: string[]) => setMe(a[0] ?? null));
  }, []);

  const prices = d.entries.filter((e) => e.msg.k === "price");
  const last = prices.at(-1);
  const usd = last ? Number(last.msg.usd) : d.vault ? Number(d.vault.oraclePrice) / 1e6 : 0;
  const v = d.vault;
  const hbarUsd = v ? (Number(v.hbar) / 1e8) * usd : 0;
  const total = v ? hbarUsd + Number(v.usdc) / 1e6 : 0;
  const exposure = total > 0 ? (hbarUsd / total) * 10_000 : 0;

  const featured =
    d.markets.find((m) => m.state === State.Open) ??
    d.markets.find((m) => m.state === State.Approved || m.state === State.Executed) ??
    d.markets[0];
  const openMarket = d.markets.find((m) => m.state === State.Open && m.closesAt > now) ?? null;
  const fv = featured ? verdictOf(featured, byMarket(d.entries, featured.id)) : null;

  const resolved = d.markets.filter((m) => m.state === State.Resolved);
  const blocked = d.markets.filter((m) => m.state === State.Refunded).length;
  const approved = d.markets.filter((m) => m.state >= State.Approved && m.state !== State.Refunded).length;
  const within = resolved.filter((m) => m.outcome.withinBudget).length;
  const pol = v?.policy;

  return (
    <div className="wrap">
      <header className="top">
        <div className="brand">
          <Logo />
          <div>
            <h1>Verdict</h1>
            <p>AI agents shouldn't be trusted. They should be priced.</p>
          </div>
        </div>
        <div className="top-right">
          <a className="pill" href={links.topic()} target="_blank" rel="noreferrer" title="Every step is published to this Hedera Consensus Service topic">
            <span className={`dot ${d.error ? "off" : ""}`} />
            Hedera testnet · HCS {CONFIG.topicId}
          </a>
          {d.updatedAt > 0 && <span className="pill num">updated {ago(d.updatedAt / 1000, now)}</span>}
        </div>
      </header>

      <section className="intro">
        <div>
          <h2>Before this vault's AI agent can trade, a market must price the risk.</h2>
          <p>
            Claude proposes a trade; a volatility model, two Claude forecasters and anyone with a wallet stake on whether the vault stays inside the owner's risk budget. The trade
            runs only if the market is confident, sized by that confidence, and wrong forecasters pay.
          </p>
        </div>
        <div className="flow">
          <div>
            <i>01</i>
            <b>Propose</b>
            <span>Strategist (Claude) asks to buy or sell, with a reason</span>
          </div>
          <div>
            <i>02</i>
            <b>Forecast</b>
            <span>Stakes on P(stays within {pol ? pct(pol.maxDrawdownBps, 0) : "X"} drawdown)</span>
          </div>
          <div>
            <i>03</i>
            <b>Decide</b>
            <span>P ≥ θ runs, sized by (P−θ)/(1−θ); else all refunded</span>
          </div>
          <div>
            <i>04</i>
            <b>Settle</b>
            <span>Scored after {pol ? duration(pol.horizon) : "H"}; calibration updates on-chain</span>
          </div>
        </div>
      </section>

      {d.error && <div className="banner">{d.error} Retrying…</div>}

      <section className="stats" aria-label="Vault and market summary">
        <div className="stat">
          <label>Vault value</label>
          <div className="v num">{v ? `$${total.toFixed(2)}` : <div className="skeleton" />}</div>
          <div className="s num">{v ? `${hbar(v.hbar)} HBAR + ${usdc(v.usdc)} USDC` : " "}</div>
        </div>
        <div className="stat">
          <label>HBAR exposure</label>
          <div className="v num">{v ? pct(exposure) : <div className="skeleton" />}</div>
          <div className="s">valued at the real price, not the testnet pool's</div>
        </div>
        <div className="stat">
          <label>HBAR price</label>
          <div className="v num">{usd ? `$${usd.toFixed(5)}` : <div className="skeleton" />}</div>
          <div className="s">{last ? `HCS #${last.seq} · ${ago(last.at, now)}` : " "}</div>
        </div>
        <div className="stat">
          <label>Owner's policy</label>
          <div className="v num">{pol ? `θ ${pct(pol.thresholdBps, 0)}` : <div className="skeleton" />}</div>
          <div className="s">{pol ? `max drawdown ${pct(pol.maxDrawdownBps, 0)} · ${duration(pol.horizon)} · quorum ${pol.minForecasters}` : " "}</div>
        </div>
        <div className="stat">
          <label>Track record</label>
          <div className="v num">{d.markets.length ? `${within}/${resolved.length} safe` : <div className="skeleton" />}</div>
          <div className="s">
            {d.markets.length} markets · {approved} approved · {blocked} blocked
          </div>
        </div>
      </section>

      <div className="grid">
        <main className="col">
          <section className="panel" aria-labelledby="floor-h">
            <div className="panel-h">
              <h3 id="floor-h">Trading floor</h3>
              <span className="small muted">{featured?.state === State.Open ? "live" : "latest market"}</span>
            </div>
            <div className="panel-b">
              {featured && fv ? (
                <>
                  <div className="mkt-head">
                    <h2>
                      #{featured.id} · {featured.sell ? "Sell" : "Buy"} ≤ {amountIn(featured, featured.maxAmountIn)}
                    </h2>
                    <span className={`chip ${fv.tone}`}>{fv.label}</span>
                    <span className="when">{clock(featured.closesAt - featured.policy.forecastWindow)}</span>
                  </div>
                  <MarketDetail m={featured} entries={d.entries} me={me} now={now} />
                </>
              ) : d.loading ? (
                <div className="skeleton" style={{ height: 120 }} />
              ) : (
                <div className="empty">No markets yet.</div>
              )}
            </div>
          </section>

          <section className="panel" aria-labelledby="px-h">
            <div className="panel-h">
              <h3 id="px-h">HBAR price and market horizons</h3>
            </div>
            <div className="panel-b">
              <PriceChart entries={d.entries} markets={d.markets} now={now} />
            </div>
          </section>

          <section className="panel" aria-labelledby="bt-h">
            <div className="panel-h">
              <h3 id="bt-h">Backtest: would the gate have helped?</h3>
            </div>
            <div className="panel-b">
              <Backtest />
            </div>
          </section>

          <section className="panel" aria-labelledby="dec-h">
            <div className="panel-h" style={{ paddingBottom: 12 }}>
              <h3 id="dec-h">Every decision</h3>
              <span className="small muted">click a row for the full reasoning</span>
            </div>
            {d.markets.map((m) => (
              <DecisionRow key={m.id} m={m} entries={d.entries} me={me} now={now} />
            ))}
          </section>
        </main>

        <aside className="col">
          <BetPanel open={openMarket} markets={d.markets} policy={pol ?? null} me={me} setMe={setMe} now={now} onDone={d.refresh} />
          <AgentFeed entries={d.entries} now={now} />
          <Leaderboard forecasters={d.forecasters} markets={d.markets} me={me} />
          <AuditFeed entries={d.entries} now={now} />
        </aside>
      </div>

      <footer>
        <div>
          <h4>Contracts (Hedera testnet)</h4>
          <ul>
            <li>
              <a href={links.contract(CONFIG.market)} target="_blank" rel="noreferrer">VerdictMarket</a>: the vault's only agent
            </li>
            <li>
              <a href={links.contract(CONFIG.vault)} target="_blank" rel="noreferrer">GuardedVault</a>: hard limits, swaps on SaucerSwap
            </li>
            <li>
              <a href={links.contract(CONFIG.registry)} target="_blank" rel="noreferrer">ForecasterRegistry</a> ·{" "}
              <a href={links.contract(CONFIG.oracle)} target="_blank" rel="noreferrer">PriceOracle</a> ·{" "}
              <a href={links.topic()} target="_blank" rel="noreferrer">HCS topic</a>
            </li>
            <li>
              <a href="https://github.com/88subarno88/Verdict" target="_blank" rel="noreferrer">Source on GitHub</a>
            </li>
          </ul>
        </div>
        <div>
          <h4>Known limits</h4>
          <ul>
            <li>The price reporter, keeper and resolver are one trusted runner; every number it reports is on HCS so it can be checked.</li>
            <li>The testnet swap pool is off-market, so risk is measured at the real HBAR price.</li>
            <li>Only executed trades are scored (a blocked trade's outcome is never known).</li>
            <li>This page only reads; it never calls an AI model. The agents run on the operator's machine.</li>
          </ul>
        </div>
      </footer>
    </div>
  );
}
