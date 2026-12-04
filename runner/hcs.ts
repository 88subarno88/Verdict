/**
 * HCS audit trail: every price sample, proposal, forecast, decision, execution,
 * resolution and claim is published to one Hedera Consensus Service topic.
 * Anyone can replay a decision from the mirror node.
 *
 * Messages are compact JSON, at most 1 KB (an HCS limit), with a `k` (kind) field.
 */
import {
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from "@hashgraph/sdk";

export const MIRROR = process.env.HEDERA_MIRROR_URL || "https://testnet.mirrornode.hedera.com";
const MAX_BYTES = 1024;

export type AuditKind =
  | "deploy"
  | "price"
  | "backfill"
  | "strategy"
  | "proposal"
  | "forecast"
  | "decision"
  | "exec"
  | "resolve"
  | "claim"
  | "fast"
  | "attest"
  | "consumer";

export type AuditMessage = { k: AuditKind; [field: string]: unknown };

export type Hcs = { client: Client; key: PrivateKey; accountId: string };

/** Shorten free text (reasons) so a message stays under the HCS size limit. */
export const clip = (s: string, n = 300) => (s.length <= n ? s : s.slice(0, n - 1) + "…");

/** fetch with retries: network blips (DNS, TLS handshakes) happen on long runs. */
async function mirrorFetch(url: string, tries = 4): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500 || i + 1 >= tries) return r;
    } catch (e) {
      if (i + 1 >= tries) throw e;
    }
    await new Promise((res) => setTimeout(res, 2_000 * (i + 1)));
  }
}

/** Hedera account id (0.0.N) of an EVM address, from the mirror node. */
export async function accountIdFor(evmAddress: string): Promise<string> {
  const r = await mirrorFetch(`${MIRROR}/api/v1/accounts/${evmAddress}`);
  if (!r.ok) throw new Error(`mirror: no account for ${evmAddress} (${r.status})`);
  return (await r.json()).account;
}

/** HCS client operated by the main key (HEDERA_PRIVATE_KEY, ECDSA). */
export async function connectHcs(): Promise<Hcs> {
  const raw = process.env.HEDERA_PRIVATE_KEY;
  if (!raw) throw new Error("HEDERA_PRIVATE_KEY is not set");
  const key = PrivateKey.fromStringECDSA(raw.replace(/^0x/, ""));
  const accountId = process.env.HEDERA_ACCOUNT_ID || (await accountIdFor("0x" + key.publicKey.toEvmAddress()));
  const client = Client.forTestnet().setOperator(accountId, key);
  return { client, key, accountId };
}

/** Create the audit topic. Only our key may submit; anyone may read. */
export async function createTopic(hcs: Hcs, memo: string): Promise<string> {
  const tx = await new TopicCreateTransaction()
    .setTopicMemo(memo)
    .setSubmitKey(hcs.key.publicKey)
    .setAdminKey(hcs.key.publicKey)
    .execute(hcs.client);
  const receipt = await tx.getReceipt(hcs.client);
  return receipt.topicId!.toString();
}

/** Publish one message; returns its HCS sequence number. */
export async function publish(hcs: Hcs, topicId: string, msg: AuditMessage): Promise<number> {
  const body = JSON.stringify({ v: 1, ...msg });
  const size = Buffer.byteLength(body);
  if (size > MAX_BYTES) throw new Error(`HCS message too large (${size} B): ${body.slice(0, 120)}`);
  const tx = await new TopicMessageSubmitTransaction({ topicId, message: body }).execute(hcs.client);
  const receipt = await tx.getReceipt(hcs.client);
  return Number(receipt.topicSequenceNumber);
}

export type TopicEntry = { seq: number; at: number; msg: AuditMessage };

/** Read topic messages from the mirror node, optionally within [fromSec, toSec] consensus time. */
export async function readTopic(topicId: string, fromSec?: number, toSec?: number): Promise<TopicEntry[]> {
  const q = new URLSearchParams({ limit: "100", order: "asc" });
  const filters: string[] = [];
  if (fromSec !== undefined) filters.push(`timestamp=gte:${fromSec}`);
  if (toSec !== undefined) filters.push(`timestamp=lte:${toSec}`);
  let url: string | null = `${MIRROR}/api/v1/topics/${topicId}/messages?${q}${filters.map((f) => "&" + f).join("")}`;
  const out: TopicEntry[] = [];
  while (url) {
    const r = await mirrorFetch(url);
    if (!r.ok) throw new Error(`mirror topic read failed: ${r.status}`);
    const page: any = await r.json();
    for (const m of page.messages ?? []) {
      try {
        out.push({
          seq: m.sequence_number,
          at: Number(m.consensus_timestamp),
          msg: JSON.parse(Buffer.from(m.message, "base64").toString("utf8")),
        });
      } catch {
        // not one of ours (or not JSON): skip
      }
    }
    url = page.links?.next ? `${MIRROR}${page.links.next}` : null;
  }
  return out;
}

export const hashscanTopic = (topicId: string) => `https://hashscan.io/testnet/topic/${topicId}`;
