import { CONFIG } from "./config";

/** One message of the HCS audit topic (compact JSON written by the keeper). */
export type Msg = { k: string; id?: number; [field: string]: unknown };
export type Entry = { seq: number; at: number; msg: Msg };

function decode(m: { sequence_number: number; consensus_timestamp: string; message: string }): Entry | null {
  try {
    const bytes = Uint8Array.from(atob(m.message), (c) => c.charCodeAt(0));
    return { seq: m.sequence_number, at: Number(m.consensus_timestamp), msg: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return null; // not one of ours
  }
}

/** All messages after `afterSeq`, oldest first, following the mirror node's pagination. */
export async function fetchTopic(afterSeq = 0): Promise<Entry[]> {
  const out: Entry[] = [];
  // the mirror node rejects gt:0, so the first load has no filter
  let url: string | null =
    `${CONFIG.mirror}/api/v1/topics/${CONFIG.topicId}/messages?limit=100&order=asc` + (afterSeq > 0 ? `&sequencenumber=gt:${afterSeq}` : "");
  while (url) {
    const r: Response = await fetch(url);
    if (!r.ok) throw new Error(`mirror node ${r.status}`);
    const page: any = await r.json();
    for (const m of page.messages ?? []) {
      const e = decode(m);
      if (e) out.push(e);
    }
    url = page.links?.next ? `${CONFIG.mirror}${page.links.next}` : null;
  }
  return out;
}

/** Messages that belong to market `id`, by kind. */
export function byMarket(entries: Entry[], id: number) {
  const of = (k: string) => entries.filter((e) => e.msg.k === k && e.msg.id === id);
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
