import { useEffect, useState } from "react";
import { aggregate, contracts, State, type MarketView, type Policy } from "../lib/chain";
import { links } from "../lib/config";
import { liveP, shareFor } from "../lib/explain";
import { payoutFor, previewPayout } from "../lib/payout";
import { duration, hbar, pct } from "../lib/format";
import { claim, connect, explainError, hasWallet, placeForecast } from "../lib/wallet";

type Props = {
  open: MarketView | null;
  markets: MarketView[];
  policy: Policy | null;
  me: string | null;
  setMe: (a: string) => void;
  now: number;
  onDone: () => void;
};

export function BetPanel({ open, markets, policy, me, setMe, now, onDone }: Props) {
  const [p, setP] = useState(80);
  const [stake, setStake] = useState("2");
  const [myWeight, setMyWeight] = useState<number | null>(null);
  const [newcomer, setNewcomer] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);

  useEffect(() => {
    if (!me) return;
    contracts.registry.weightOf(me).then((w: bigint) => setMyWeight(Number(w))).catch(() => setMyWeight(null));
    contracts.registry.isNewcomer(me).then((n: boolean) => setNewcomer(n)).catch(() => setNewcomer(true));
  }, [me, markets]);

  const doConnect = async () => {
    setMsg(null);
    try {
      setMe(await connect());
    } catch (e) {
      setMsg({ ok: false, text: explainError(e) });
    }
  };

  const claimable = me
    ? markets.flatMap((m) =>
        m.forecasts
          .filter((f) => m.version === 2 && f.forecaster.toLowerCase() === me.toLowerCase() && !f.claimed && (m.state === State.Resolved || m.state === State.Refunded))
          .map((f) => ({ m, amount: payoutFor(m, f) ?? 0n })),
      )
    : [];

  const left = open ? open.closesAt - now : 0;
  const canBet = !!open && left > 0;
  const stakeNum = Number(stake);
  const stakeTb = Number.isFinite(stakeNum) && stakeNum > 0 ? BigInt(Math.round(stakeNum * 1e8)) : 0n;
  const pBps = p * 100;

  let preview: { newP: number; within: bigint; breach: bigint; share: number } | null = null;
  if (open && stakeTb > 0n) {
    const counted = open.policy.influenceCap > 0n && stakeTb > open.policy.influenceCap ? open.policy.influenceCap : stakeTb;
    const mine = { pBps, weightBps: myWeight ?? 5000, counted, newcomer };
    const agg = aggregate([...open.forecasts, mine], open.policy.newcomerShareBps);
    const newP = agg.weightSum === 0n ? 0 : Number(agg.weightedP / agg.weightSum);
    const pay = previewPayout(open, pBps, stakeTb);
    preview = { newP, ...pay, share: shareFor(open, newP) };
  }

  const already = !!(open && me && open.forecasts.some((f) => f.forecaster.toLowerCase() === me.toLowerCase()));
  const isProposer = !!(open && me && open.proposer.toLowerCase() === me.toLowerCase());
  const minStake = open ? Number(open.policy.minStake) / 1e8 : 1;

  const submit = async () => {
    if (!open) return;
    setBusy(true);
    setMsg(null);
    try {
      const tx = await placeForecast(open.id, pBps, stakeNum);
      setMsg({ ok: true, text: `Forecast placed: ${p}% with ${stakeNum} HBAR.`, tx });
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: explainError(e) });
    } finally {
      setBusy(false);
    }
  };

  const doClaim = async (id: number) => {
    setBusy(true);
    setMsg(null);
    try {
      const tx = await claim(id);
      setMsg({ ok: true, text: `Claimed market #${id}.`, tx });
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: explainError(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel" aria-labelledby="bet-h">
      <div className="panel-h">
        <h3 id="bet-h">Bet on the verdict</h3>
        {me ? <span className="small muted num">{me.slice(0, 6)}…{me.slice(-4)}</span> : null}
      </div>
      <div className="panel-b">
        {canBet && open ? (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
              <span className="small muted">Market #{open.id} closes in</span>
              <span className="countdown num">{Math.floor(left / 60)}:{String(Math.floor(left % 60)).padStart(2, "0")}</span>
            </div>
            <p className="small muted" style={{ marginTop: 2 }}>
              Will the vault stay within a {pct(open.policy.maxDrawdownBps, 0)} drawdown over {duration(open.policy.horizon)} if this trade runs?
            </p>
            <div className="field">
              <label htmlFor="p">
                <span>Your probability it stays within budget</span>
                <b className="num">{p}%</b>
              </label>
              <input id="p" type="range" min={1} max={99} value={p} onChange={(e) => setP(Number(e.target.value))} />
            </div>
            <div className="field">
              <label htmlFor="stake">
                <span>Stake (testnet HBAR)</span>
                <span className="faint">min {minStake}</span>
              </label>
              <input id="stake" type="number" min={minStake} step="0.5" value={stake} onChange={(e) => setStake(e.target.value)} />
            </div>
            {preview && (
              <dl className="kv">
                <dt>Your track-record weight</dt>
                <dd>
                  {pct(myWeight ?? 5000, 0)}
                  {newcomer ? " · newcomer" : ""}
                </dd>
                <dt>P now → with you</dt>
                <dd>
                  {pct(liveP(open))} → <b>{pct(preview.newP)}</b>
                </dd>
                <dt>Trade size if it closed now</dt>
                <dd>{(preview.share * 100).toFixed(0)}% of request</dd>
                <dt>You get if within budget</dt>
                <dd className={preview.within >= stakeTb ? "pos" : "neg"}>{hbar(preview.within, 3)}</dd>
                <dt>You get if it breaches</dt>
                <dd className={preview.breach >= stakeTb ? "pos" : "neg"}>{hbar(preview.breach, 3)}</dd>
              </dl>
            )}
            {!me ? (
              <button className="btn primary" style={{ width: "100%" }} onClick={doConnect} disabled={!hasWallet()}>
                {hasWallet() ? "Connect wallet to bet" : "Install MetaMask to bet"}
              </button>
            ) : (
              <button
                className="btn primary"
                style={{ width: "100%" }}
                disabled={busy || already || isProposer || !(stakeNum >= minStake)}
                onClick={submit}
              >
                {busy ? "Waiting for the wallet…" : already ? "You already forecast here" : isProposer ? "Proposer cannot forecast" : `Stake ${stakeNum || 0} HBAR on ${p}%`}
              </button>
            )}
            <p className="small faint" style={{ marginTop: 8, marginBottom: 0 }}>
              Newcomers together count for at most {pct(open.policy.newcomerShareBps, 0)} of P until they have a track record, so new wallets can't take over the vote. Approved or
              blocked, the market is settled on what the full trade would have done: you can win by warning against a bad trade.
            </p>
          </>
        ) : (
          <>
            <div className="note">
              No market is open right now. A market opens for {duration(policy?.forecastWindow ?? 180)} each time the Strategist proposes a trade (it reviews the vault about
              every 30 minutes, and holds when no trade is worth making). This panel lights up when one opens.
            </div>
            {!me && (
              <button className="btn" style={{ width: "100%", marginTop: 12 }} onClick={doConnect} disabled={!hasWallet()}>
                {hasWallet() ? "Connect wallet" : "Install MetaMask to bet"}
              </button>
            )}
          </>
        )}

        {claimable.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <div className="small muted" style={{ marginBottom: 6 }}>Your payouts</div>
            {claimable.map(({ m, amount }) => (
              <div key={m.key} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "4px 0" }}>
                <span className="num">
                  #{m.id} · {hbar(amount, 3)} HBAR
                </span>
                <button className="btn small" disabled={busy} onClick={() => doClaim(m.id)}>
                  Claim
                </button>
              </div>
            ))}
          </div>
        )}

        {msg && (
          <div className={msg.ok ? "ok" : "err"} role="status">
            {msg.text}{" "}
            {msg.tx && (
              <a href={links.tx(msg.tx)} target="_blank" rel="noreferrer">
                view tx
              </a>
            )}
          </div>
        )}
        <p className="small faint" style={{ marginBottom: 0, marginTop: 10 }}>
          Hedera testnet only. Free testnet HBAR: <a href="https://portal.hedera.com" target="_blank" rel="noreferrer">portal.hedera.com</a>.
        </p>
      </div>
    </section>
  );
}
