import { CONFIG, links, type CrossRun } from "../lib/config";

type Row = { name: string; chain: string; explorer: string; addr: string; runs: CrossRun[] };

/**
 * The same Hedera decision, enforced on other chains: an approved market is
 * signed as an EIP-712 Verdict, and a Uniswap v4 hook (Unichain Sepolia) or a
 * Tachi vault (Bitcoin Signet) checks it before letting the trade through.
 * Data comes from the demo logs exported with the page; nothing here is live.
 */
export function CrossChain() {
  const cc = CONFIG.crossChain;
  const rows: Row[] = [];
  if (cc?.unichain) rows.push({ name: "Uniswap v4 hook", chain: "Unichain Sepolia", explorer: cc.unichain.explorer, addr: cc.unichain.hook, runs: cc.unichain.runs });
  if (cc?.tachi) rows.push({ name: "Tachi vault", chain: "Bitcoin Signet (EVM)", explorer: cc.tachi.explorer, addr: cc.tachi.vault, runs: cc.tachi.runs });

  return (
    <section className="panel" aria-labelledby="cc-h">
      <div className="panel-h">
        <h3 id="cc-h">Same verdict, other chains</h3>
      </div>
      <div className="panel-b">
        <p className="small muted" style={{ marginTop: 0 }}>
          An approved market is signed as a Verdict (EIP-712: market, id, side, max size, deadline). A Uniswap v4 hook and a Tachi vault let a trade through only with a valid
          one, up to its size, once. A blocked market is never signed.
        </p>
        {rows.length === 0 ? (
          <div className="empty small">Built and tested (local v4 PoolManager and a Unichain Sepolia fork); live runs are listed here once they happen.</div>
        ) : (
          rows.map((r) => (
            <div key={r.name} style={{ marginBottom: 10 }}>
              <div className="small">
                <b>{r.name}</b> · {r.chain} ·{" "}
                <a href={`${r.explorer}/address/${r.addr}`} target="_blank" rel="noreferrer">
                  contract
                </a>
              </div>
              <ul className="feed">
                {r.runs
                  .filter((x) => x.step === "allowed" || x.step === "rejected" || x.step === "refused")
                  .slice(-5)
                  .reverse()
                  .map((x, i) => (
                    <li key={i}>
                      <span className={`chip ${x.step === "allowed" ? "approved" : "blocked"}`} style={{ fontSize: 11 }}>
                        {x.step}
                      </span>{" "}
                      {x.id ? `#${x.id} ` : ""}
                      {x.why ?? (x.amountIn ? `${x.amountIn} in` : "")}{" "}
                      {x.tx && (
                        <a href={`${r.explorer}/tx/${x.tx}`} target="_blank" rel="noreferrer">
                          tx
                        </a>
                      )}
                    </li>
                  ))}
              </ul>
            </div>
          ))
        )}
        <p className="small faint" style={{ margin: 0 }}>
          The deciding market lives on Hedera: <a href={links.contract(CONFIG.market)} target="_blank" rel="noreferrer">VerdictMarketV2</a>.
        </p>
      </div>
    </section>
  );
}
