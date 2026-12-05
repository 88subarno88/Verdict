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
import { Hero } from "./components/Hero";
import { HowItWorks } from "./components/HowItWorks";

const PAGES = [
  { id: "live", label: "Live" },
  { id: "decisions", label: "Decisions" },
  { id: "forecasters", label: "Forecasters" },
  { id: "backtest", label: "Backtest" },
  { id: "how", label: "How it works" },
] as const;
type Page = (typeof PAGES)[number]["id"];

const pageFromHash = (): Page => {
  const h = window.location.hash.replace(/^#\/?/, "");
  return (PAGES.find((p) => p.id === h)?.id ?? "live") as Page;
};

function usePage(): Page {
  const [page, setPage] = useState<Page>(pageFromHash);
  useEffect(() => {
    const on = () => {
      setPage(pageFromHash());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return page;
}

function Mark() {
  return (
    <div className="mark" aria-hidden>
      <svg width="18" height="18" viewBox="0 0 24 24">
        <path d="M4 12.5l5 5L20 6" stroke="#00463c" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function DecisionRow({ m, entries, me, now }: { m: MarketView; entries: ReturnType<typeof useVerdict>["entries"]; me: string | null; now: number }) {
  const [open, setOpen] = useState(false);
  const v = verdictOf(m, byMarket(entries, m));
  const P = m.state === State.Open ? liveP(m) : m.probBps;
  const sized = m.amountIn > 0n ? ` → ${amountIn(m, m.amountIn)}` : "";
  return (
    <>
      <button className="drow" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`id ${m.version === 1 ? "faint" : ""}`}>{m.label}</span>
        <span className="t">
          <b>{m.sell ? "Sell" : "Buy"}</b> up to {amountIn(m, m.maxAmountIn)}
          <span className="muted">{sized}</span>
          <span className="faint small hide-sm"> · {clock(m.closesAt - m.policy.forecastWindow)}</span>
        </span>
        <span className="num hide-sm">{m.forecasts.length ? `P ${pct(P)}` : "—"}</span>
        <span className={`chip ${v.tone}`}>{v.label}</span>
        <span className="caret" aria-hidden>
          ›
        </span>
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
  const page = usePage();
  const [me, setMe] = useState<string | null>(null);

  useEffect(() => {
    window.ethereum?.on?.("accountsChanged", (a: string[]) => setMe(a[0] ?? null));
  }, []);

  const prices = d.entries.filter((e) => e.v === 2 && e.msg.k === "price");
  const last = prices.at(-1);
  const usd = last ? Number(last.msg.usd) : d.vault ? Number(d.vault.oraclePrice) / 1e6 : 0;
  const v = d.vault;
  const hbarUsd = v ? (Number(v.hbar) / 1e8) * usd : 0;
  const total = v ? hbarUsd + Number(v.usdc) / 1e6 : 0;
  const exposure = total > 0 ? (hbarUsd / total) * 10_000 : 0;
  const pol = v?.policy ?? null;

  const featured =
    d.markets.find((m) => m.state === State.Open) ??
    d.markets.find((m) => m.state === State.Approved || m.state === State.Executed || m.state === State.Blocked) ??
    d.markets[0] ??
    null;
  const openMarket = d.markets.find((m) => m.version === 2 && m.state === State.Open && m.closesAt > now) ?? null;

  const resolved = d.markets.filter((m) => m.state === State.Resolved);
  const decided = d.markets.filter((m) => m.state !== State.Open && m.state !== State.Refunded && m.state !== State.None);
  // stopped = blocked at close, or refunded (no quorum; v1 also refunded its blocked markets)
  const blocked = d.markets.filter((m) => !m.approved && m.state !== State.Open && m.state !== State.None).length;
  const approved = decided.filter((m) => m.approved).length;
  const right = resolved.filter((m) => m.outcome.withinBudget === m.approved).length;
  const keeperAge = d.keeperSeen ? now - d.keeperSeen : Infinity;
  const keeperOffline = !d.loading && keeperAge > 15 * 60;

  const figures = (
    <div className="figures" aria-label="Vault and market summary">
      <div>
        <label>Vault value</label>
        <div className="v">{v ? `$${total.toFixed(2)}` : <div className="skeleton" />}</div>
        <div className="s">{v ? `${hbar(v.hbar)} HBAR + ${usdc(v.usdc)} USDC` : " "}</div>
      </div>
      <div>
        <label>Share in HBAR</label>
        <div className="v">{v ? pct(exposure) : <div className="skeleton" />}</div>
        <div className="s">valued at the real price</div>
      </div>
      <div>
        <label>HBAR price</label>
        <div className="v">{usd ? `$${usd.toFixed(5)}` : <div className="skeleton" />}</div>
        <div className="s">{last ? `CoinGecko, HCS #${last.seq}, ${ago(last.at, now)}` : " "}</div>
      </div>
      <div>
        <label>Owner's bar</label>
        <div className="v">{pol ? `θ ${pct(pol.thresholdBps, 0)}` : <div className="skeleton" />}</div>
        <div className="s">{pol ? `loss limit ${pct(pol.maxDrawdownBps, 0)} in ${duration(pol.horizon)}, quorum ${pol.minForecasters}` : " "}</div>
      </div>
      <div>
        <label>Right calls</label>
        <div className="v">{d.markets.length ? `${right} of ${resolved.length}` : <div className="skeleton" />}</div>
        <div className="s">
          {approved} approved, {blocked} stopped
        </div>
      </div>
    </div>
  );

  const heads: Record<Exclude<Page, "live">, { title: string; sub: string }> = {
    decisions: {
      title: d.markets.length ? `${d.markets.length} trades put to the market, ${blocked} stopped` : "Every decision",
      sub: "Each row is one proposal: who asked, what the forecasters said, what ran and how it ended. Open a row for the full reasoning and the transactions.",
    },
    forecasters: {
      title: "Influence is earned by beating the crowd, not by staking more",
      sub: "Weights live on-chain in the ForecasterRegistry. Copying the consensus earns nothing; a confident miss costs a lot. Next to it, the raw HCS audit trail.",
    },
    backtest: {
      title: "For a reckless agent, the gate cut hours over the risk budget by about a quarter",
      sub: "90 days of real HBAR prices to Dec 5, and the same prices with the trend flipped. The gate prices risk; it doesn't pick direction.",
    },
    how: {
      title: "An AI agent proposes. A market decides.",
      sub: "Verdict is a decision market that gates an agent's trades on Hedera: the trade runs only if forecasters with money at stake are confident enough.",
    },
  };

  return (
    <>
      <header className="band">
        <div className="band-in">
          <div className="top">
            <div className="brand">
              <Mark />
              <div>
                <h1>Verdict</h1>
                <p>AI agents shouldn't be trusted. They should be priced.</p>
              </div>
            </div>
            <a className="live" href={links.topic()} target="_blank" rel="noreferrer" title="Every step is published to this Hedera Consensus Service topic">
              <span className={`dot ${d.error || keeperOffline ? "off" : ""}`} />
              Hedera testnet · HCS {CONFIG.topicId}
              {d.updatedAt > 0 && <span style={{ opacity: 0.7 }}>· {ago(d.updatedAt / 1000, now)}</span>}
            </a>
          </div>

          {page === "live" ? (
            <>
              <Hero m={featured} entries={d.entries} now={now} />
              {figures}
            </>
          ) : (
            <div className="pagehead">
              <h2>{heads[page].title}</h2>
              <p>{heads[page].sub}</p>
            </div>
          )}

          <nav className="nav" aria-label="Pages">
            {PAGES.map((p) => (
              <a key={p.id} href={`#${p.id}`} aria-current={page === p.id ? "page" : undefined}>
                {p.label}
                {p.id === "decisions" && d.markets.length > 0 && <span className="count">{d.markets.length}</span>}
              </a>
            ))}
          </nav>
        </div>
      </header>

      <main>
        <div className="in">
          {d.error && <div className="banner">{d.error} Retrying…</div>}
          {keeperOffline && !d.error && (
            <div className="banner">
              The keeper (the operator's machine that runs the agents) has been quiet for {d.keeperSeen ? duration(keeperAge) : "a while"}. Everything here is still read
              live from Hedera; new markets start when it is back.
            </div>
          )}

          {page === "live" && (
            <div className="live-grid">
              <section className="panel g-case" aria-labelledby="case-h">
                <div className="panel-h">
                  <h3 id="case-h">The case for {featured ? `market ${featured.label}` : "the latest market"}</h3>
                </div>
                <div className="panel-b">
                  {featured ? (
                    <MarketDetail m={featured} entries={d.entries} me={me} now={now} gauge={false} />
                  ) : d.loading ? (
                    <div className="skeleton" style={{ height: 120 }} />
                  ) : (
                    <div className="empty">No markets yet.</div>
                  )}
                </div>
              </section>
              <div className="stack-col g-mid">
                <section className="panel" aria-labelledby="px-h">
                  <div className="panel-h">
                    <h3 id="px-h">HBAR price, from the keeper's samples on HCS</h3>
                    <span className="small muted">shaded: each market's settlement hour</span>
                  </div>
                  <div className="panel-b">
                    <PriceChart entries={d.entries} markets={d.markets} now={now} />
                  </div>
                </section>
                <section className="panel" aria-labelledby="rec-h">
                  <div className="panel-h" style={{ paddingBottom: 12 }}>
                    <h3 id="rec-h">Latest decisions</h3>
                    <a className="small" href="#decisions">
                      all {d.markets.length}
                    </a>
                  </div>
                  {d.markets.slice(0, 6).map((m) => (
                    <DecisionRow key={m.key} m={m} entries={d.entries} me={me} now={now} />
                  ))}
                  {d.loading && (
                    <div className="panel-b">
                      <div className="skeleton" style={{ height: 60 }} />
                    </div>
                  )}
                </section>
              </div>
              <div className="stack-col g-side">
                <BetPanel open={openMarket} markets={d.markets} policy={pol} me={me} setMe={setMe} now={now} onDone={d.refresh} />
                <AgentFeed entries={d.entries} now={now} />
              </div>
            </div>
          )}

          {page === "decisions" && (
            <>
              <div className="tally">
                <div>
                  <b>{d.markets.length}</b>
                  <span>proposals</span>
                </div>
                <div>
                  <b className="pos">{approved}</b>
                  <span>approved, most of them sized down</span>
                </div>
                <div>
                  <b className="neg">{blocked}</b>
                  <span>blocked or refunded</span>
                </div>
                <div>
                  <b>
                    {right}/{resolved.length}
                  </b>
                  <span>right calls once settled</span>
                </div>
              </div>
              <section className="panel" aria-labelledby="dec-h">
                <div className="panel-h" style={{ paddingBottom: 12 }}>
                  <h3 id="dec-h">Every decision, newest first</h3>
                  <span className="small muted">v1 markets (Dec 3–4) are history from the first contract</span>
                </div>
                {d.markets.map((m) => (
                  <DecisionRow key={m.key} m={m} entries={d.entries} me={me} now={now} />
                ))}
                {d.loading && (
                  <div className="panel-b">
                    <div className="skeleton" style={{ height: 60 }} />
                  </div>
                )}
              </section>
            </>
          )}

          {page === "forecasters" && (
            <div className="cols even">
              <Leaderboard forecasters={d.forecasters} markets={d.markets} me={me} />
              <AuditFeed entries={d.entries} now={now} />
            </div>
          )}

          {page === "backtest" && (
            <section className="panel" aria-labelledby="bt-h">
              <div className="panel-h">
                <h3 id="bt-h">Would the gate have helped?</h3>
              </div>
              <div className="panel-b">
                <Backtest />
              </div>
            </section>
          )}

          {page === "how" && <HowItWorks pol={pol} />}
        </div>
      </main>

      <footer>
        <div className="in">
          <span>Reads Hedera testnet directly from your browser. It never calls an AI model; the agents run on the operator's machine.</span>
          <span>
            <a href="https://github.com/88subarno88/Verdict" target="_blank" rel="noreferrer">
              Source on GitHub
            </a>{" "}
            · <a href="#how">How it works</a>
          </span>
        </div>
      </footer>
    </>
  );
}
