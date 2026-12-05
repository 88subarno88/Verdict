import type { Policy } from "../lib/chain";
import { CONFIG, links } from "../lib/config";
import { duration, pct } from "../lib/format";
import { CrossChain } from "./CrossChain";

/** The mechanism as one line with four stops, then the agents, the contracts and the limits. */
export function HowItWorks({ pol }: { pol: Policy | null }) {
  const th = pol ? pct(pol.thresholdBps, 0) : "θ";
  const full = pol ? pct(pol.fullSizeBps, 0) : "95%";
  const dd = pol ? pct(pol.maxDrawdownBps, 0) : "1%";
  const hz = pol ? duration(pol.horizon) : "1 h";
  const win = pol ? duration(pol.forecastWindow) : "3 min";
  return (
    <>
      <section className="panel" aria-labelledby="route-h">
        <div className="panel-h">
          <h3 id="route-h">One trade, four stops</h3>
          <span className="small muted">every stop is a transaction and an HCS message</span>
        </div>
        <div className="panel-b">
          <div className="route">
            <div className="stop">
              <h4>Propose</h4>
              <p>The Strategist (Claude Sonnet) reviews the vault every 30 minutes and holds, or asks to buy or sell up to an amount, with a reason.</p>
              <p className="small">Only the reason's hash goes on-chain; the text goes to HCS and this page re-hashes it.</p>
            </div>
            <div className="stop">
              <h4>Forecast</h4>
              <p>
                For {win}, forecasters stake HBAR on one question: with the full trade done, does the vault stay within a {dd} loss over {hz}?
              </p>
              <p className="small">A volatility model, two Claude forecasters and anyone with a wallet. New wallets together count for at most 15%.</p>
            </div>
            <div className="stop">
              <h4>Decide</h4>
              <span className="formula">P = Σ stake·weight·p / Σ stake·weight</span>
              <div className="fork">
                <span className="go">P above {th}: runs, at full size from {full}</span>
                <span className="stopit">P at or below {th}: blocked</span>
              </div>
            </div>
            <div className="stop">
              <h4>Settle</h4>
              <p>
                {hz} later, approved or blocked, the market is scored on what the full trade would have done, from the keeper's price samples on HCS.
              </p>
              <p className="small">Payouts follow a strictly proper wagering rule (Lambert et al.), so stating your true belief pays best.</p>
            </div>
          </div>
        </div>
      </section>

      <div className="cols three">
        <section className="panel" aria-labelledby="ag-h2">
          <div className="panel-h">
            <h3 id="ag-h2">Who forecasts</h3>
          </div>
          <div className="panel-b">
            <ul className="list">
              <li>
                <b>Quant</b>, no LLM: EWMA volatility and the barrier-crossing probability, corrected for 2-minute price sampling.
              </li>
              <li>
                <b>Analyst</b>, Claude Haiku: what the maths can't see, such as BTC moves, HBAR funding and open interest, time of day, and the proposal's text.
              </li>
              <li>
                <b>Contrarian</b>, Claude Haiku: sees the forecasts already placed and stress-tests them.
              </li>
              <li>
                <b>You</b>: any EVM wallet on Hedera testnet, from the Bet panel on the Live page.
              </li>
            </ul>
            <p className="small muted" style={{ marginBottom: 0 }}>
              The models run with no tools and only read text, so an injected instruction can at most move one forecast. This page never calls a model.
            </p>
          </div>
        </section>

        <CrossChain />

        <section className="panel" aria-labelledby="lim-h">
          <div className="panel-h">
            <h3 id="lim-h">Known limits</h3>
          </div>
          <div className="panel-b">
            <ul className="list small">
              <li>The price reporter, keeper and resolver are one trusted runner; every number it reports is on HCS so it can be checked.</li>
              <li>The testnet pool is off-market, so risk is measured at the real HBAR price and ignores the trade's own price impact.</li>
              <li>The owner marks the three house forecasters as established; everyone else starts as a newcomer.</li>
              <li>The vault owner can still trade directly: the market is the agent, not the owner.</li>
            </ul>
          </div>
        </section>
      </div>

      <section className="panel" aria-labelledby="ct-h">
        <div className="panel-h">
          <h3 id="ct-h">Contracts on Hedera testnet</h3>
        </div>
        <div className="panel-b scroll">
          <table className="lb">
            <tbody>
              {[
                ["VerdictMarketV2", CONFIG.market, "the vault's only agent: markets, decisions, settlement"],
                ["GuardedVault", CONFIG.vault, "holds HBAR and USDC; per-trade and daily caps, cooldown, slippage; swaps on SaucerSwap"],
                ["ForecasterRegistryV2", CONFIG.registry, "track records and weights"],
                ["PriceOracle", CONFIG.oracle, "HBAR price from CoinGecko, each sample cited by its HCS number"],
              ].map(([name, addr, what]) => (
                <tr key={name}>
                  <td style={{ fontWeight: 600, whiteSpace: "nowrap" }}>
                    <a href={links.contract(addr)} target="_blank" rel="noreferrer">
                      {name}
                    </a>
                  </td>
                  <td className="muted">{what}</td>
                  <td className="mono faint" style={{ whiteSpace: "nowrap" }}>
                    {addr.slice(0, 6)}…{addr.slice(-4)}
                  </td>
                </tr>
              ))}
              <tr>
                <td style={{ fontWeight: 600 }}>
                  <a href={links.topic()} target="_blank" rel="noreferrer">
                    HCS topic
                  </a>
                </td>
                <td className="muted">every price sample, proposal, forecast, decision, swap and settlement</td>
                <td className="mono faint">{CONFIG.topicId}</td>
              </tr>
              {CONFIG.legacy && (
                <tr>
                  <td style={{ fontWeight: 600 }}>
                    <a href={links.contract(CONFIG.legacy.market)} target="_blank" rel="noreferrer">
                      v1 market
                    </a>
                  </td>
                  <td className="muted">
                    markets v1 #1–#7 (Dec 3–4), kept as history ·{" "}
                    <a href={links.topic(CONFIG.legacy.topicId)} target="_blank" rel="noreferrer">
                      v1 topic
                    </a>
                  </td>
                  <td className="mono faint">{CONFIG.legacy.topicId}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
