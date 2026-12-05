import { useCallback, useEffect, useRef, useState } from "react";
import { fetchAfter, fetchLatest, type Entry } from "./hcs";
import { loadForecasters, loadMarkets, loadVault, type ForecasterStats, type MarketView, type VaultView } from "./chain";
import { CONFIG } from "./config";

export type VerdictData = {
  entries: Entry[]; // live (v2) topic, then the v1 history topic, each oldest first
  keeperSeen: number; // unix time of the newest keeper message (price sample or step); 0 if none
  markets: MarketView[]; // newest first
  vault: VaultView | null;
  forecasters: ForecasterStats[];
  error: string | null;
  loading: boolean;
  updatedAt: number;
  refresh: () => void;
};

const HCS_POLL_MS = 5_000;
const CHAIN_POLL_MS = 20_000;

/**
 * Live state: the HCS topic (polled every 5 s for new messages) and the
 * contracts (refreshed when a market event lands on HCS, and every 20 s).
 * Read-only; nothing here can trigger an LLM call or a transaction.
 */
export function useVerdict(): VerdictData {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [markets, setMarkets] = useState<MarketView[]>([]);
  const [vault, setVault] = useState<VaultView | null>(null);
  const [forecasters, setForecasters] = useState<ForecasterStats[]>([]);
  const [chainError, setChainError] = useState<string | null>(null);
  const [hcsError, setHcsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState(0);
  const lastSeq = useRef(0);
  const legacyLoaded = useRef(false);
  const marketsRef = useRef<MarketView[]>([]);
  const busy = useRef(false);
  const hcsBusy = useRef(false);

  const loadChain = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const [ms, v] = await Promise.all([loadMarkets(marketsRef.current), loadVault()]);
      marketsRef.current = ms;
      setMarkets(ms);
      setVault(v);
      const addrs = new Set<string>(Object.keys(CONFIG.house).filter((a) => CONFIG.house[a] !== "whale"));
      for (const m of ms) for (const f of m.forecasts) addrs.add(f.forecaster);
      setForecasters(await loadForecasters([...addrs]));
      setChainError(null);
      setUpdatedAt(Date.now());
    } catch (e: any) {
      setChainError(`Chain read failed: ${e?.shortMessage ?? e?.message ?? e}`);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, []);

  const loadHcs = useCallback(async () => {
    if (hcsBusy.current) return false;
    hcsBusy.current = true;
    try {
      // first load: newest pages only; then poll for what came after
      const fresh = lastSeq.current === 0 ? await fetchLatest(CONFIG.topicId, 2) : await fetchAfter(CONFIG.topicId, 2, lastSeq.current);
      const news = fresh.filter((e) => e.seq > lastSeq.current);
      let old: Entry[] = [];
      if (!legacyLoaded.current && CONFIG.legacy) {
        old = await fetchLatest(CONFIG.legacy.topicId, 1, 20).catch(() => []);
        legacyLoaded.current = true;
      }
      setHcsError(null);
      if (news.length === 0 && old.length === 0) return false;
      if (news.length) lastSeq.current = news.at(-1)!.seq;
      setEntries((prev) => [...prev.filter((e) => e.v === 1), ...old, ...prev.filter((e) => e.v === 2), ...news]);
      return news.some((e) => e.msg.k !== "price" && e.msg.k !== "backfill");
    } catch (e: any) {
      setHcsError(`Mirror node read failed: ${e?.message ?? e}`);
      return false;
    } finally {
      hcsBusy.current = false;
    }
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      await Promise.all([loadHcs(), loadChain()]);
    })();
    const hcsTimer = setInterval(async () => {
      if (!alive || document.hidden) return;
      if (await loadHcs()) loadChain();
    }, HCS_POLL_MS);
    const chainTimer = setInterval(() => alive && !document.hidden && loadChain(), CHAIN_POLL_MS);
    return () => {
      alive = false;
      clearInterval(hcsTimer);
      clearInterval(chainTimer);
    };
  }, [loadHcs, loadChain]);

  const live = entries.filter((e) => e.v === 2);
  const keeperSeen = live.length ? live.at(-1)!.at : 0;
  return { entries, keeperSeen, markets, vault, forecasters, error: hcsError ?? chainError, loading, updatedAt, refresh: loadChain };
}

/** Re-render every second (countdowns). */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
