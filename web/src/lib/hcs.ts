import { CONFIG } from "./config";
import type { MarketView } from "./chain";

/** One message of an HCS audit topic (compact JSON written by the keeper). */
export type Msg = { k: string; id?: number; [field: string]: unknown };
/** v = 2 for the live topic, 1 for the v1 history topic (market ids restart at 1 in v2). */
export type Entry = { seq: number; at: number; msg: Msg; v: 1 | 2; topicId: string };

function decode(m: { sequence_number: number; consensus_timestamp: string; message: string }, v: 1 | 2, topicId: string): Entry | null {
  try {
    const bytes = Uint8Array.from(atob(m.message), (c) => c.charCodeAt(0));
    return { seq: m.sequence_number, at: Number(m.consensus_timestamp), msg: JSON.parse(new TextDecoder().decode(bytes)), v, topicId };
  } catch {
    return null; // not one of ours
  }
}

async function page(url: string) {
  const r: Response = await fetch(url);
  if (!r.ok) throw new Error(`mirror node ${r.status}`);
  return r.json() as Promise<any>;
}

/**
 * First load: the newest messages first (up to maxPages × 100), so the page is
 * fast however long the topic gets. Returned oldest first.
 */
export async function fetchLatest(topicId: string, v: 1 | 2, maxPages = 10): Promise<Entry[]> {
  const out: Entry[] = [];
  let url: string | null = `${CONFIG.mirror}/api/v1/topics/${topicId}/messages?limit=100&order=desc`;
  for (let i = 0; url && i < maxPages; i++) {
    const p = await page(url);
    for (const m of p.messages ?? []) {
      const e = decode(m, v, topicId);
      if (e) out.push(e);
    }
    url = p.links?.next ? `${CONFIG.mirror}${p.links.next}` : null;
  }
  return out.reverse();
}

/** Messages after `afterSeq`, oldest first (polling). */
export async function fetchAfter(topicId: string, v: 1 | 2, afterSeq: number): Promise<Entry[]> {
  const out: Entry[] = [];
  let url: string | null = `${CONFIG.mirror}/api/v1/topics/${topicId}/messages?limit=100&order=asc&sequencenumber=gt:${afterSeq}`;
  while (url) {
    const p = await page(url);
    for (const m of p.messages ?? []) {
      const e = decode(m, v, topicId);
      if (e) out.push(e);
    }
    url = p.links?.next ? `${CONFIG.mirror}${p.links.next}` : null;
  }
  return out;
}

/** Messages that belong to market `m` (its version's topic and id), by kind. */
export function byMarket(entries: Entry[], m: Pick<MarketView, "version" | "id">) {
  const of = (k: string) => entries.filter((e) => e.v === m.version && e.msg.k === k && e.msg.id === m.id);
  return {
    proposal: of("proposal")[0],
    forecasts: of("forecast"),
    decision: of("decision").at(-1),
    exec: of("exec")[0],
    resolve: of("resolve")[0],
    backfill: of("backfill")[0],
    claims: of("claim"),
  };
}
