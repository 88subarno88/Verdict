/**
 * The Verdict plugin inside Hedera Agent Kit v4, without an LLM in the loop:
 * registers verdictPlugin() with HederaAgentAPI and calls its tools the way an
 * agent framework would (LangChain, Vercel AI SDK, MCP all dispatch the same way).
 *
 *   npm run plugin:demo                         # read the policy and the latest market
 *   PROPOSE=1 SIDE=buy AMOUNT=5 REASON="..." npm run plugin:demo    # also propose a trade (operator account)
 *   ID=3 P=0.8 STAKE=1 npm run plugin:demo      # forecast on market 3 as this account
 */
import "dotenv/config";
import { Client, PrivateKey } from "@hiero-ledger/sdk";
import { AgentMode, HederaAgentAPI } from "@hashgraph/hedera-agent-kit";
import { verdictPlugin } from "../plugin/verdict-plugin";
import { accountIdFor } from "../runner/hcs";
import { loadVerdict } from "./hedera";

async function main() {
  const dep = loadVerdict();
  const raw = process.env.HEDERA_PRIVATE_KEY;
  if (!raw) throw new Error("HEDERA_PRIVATE_KEY is not set");
  const key = PrivateKey.fromStringECDSA(raw.replace(/^0x/, ""));
  const accountId = process.env.HEDERA_ACCOUNT_ID || (await accountIdFor("0x" + key.publicKey.toEvmAddress()));
  const client = Client.forTestnet().setOperator(accountId, key);

  const plugin = verdictPlugin({ market: dep.verdict.market, vault: dep.vault, oracle: dep.verdict.oracle, topicId: dep.verdict.topicId });
  const context = { accountId, mode: AgentMode.AUTONOMOUS };
  const api = new HederaAgentAPI(client, context, plugin.tools(context));
  console.log("tools:", api.listTools().map((t) => t.method).join(", "));

  const say = (s: string) => console.log("\n" + JSON.parse(s).humanMessage);
  try {
    say(await api.run("verdict_get_policy", {}));
    if (process.env.PROPOSE === "1") {
      say(
        await api.run("verdict_propose_trade", {
          side: process.env.SIDE || "buy",
          amount: Number(process.env.AMOUNT || "5"),
          reason: process.env.REASON || "Agent Kit plugin test: small rebalance toward the 40% HBAR target",
        }),
      );
    }
    if (process.env.ID && process.env.P) {
      say(await api.run("verdict_forecast", { id: Number(process.env.ID), probability: Number(process.env.P), stakeHbar: Number(process.env.STAKE || "1") }));
    }
    if (!process.env.PROPOSE) say(await api.run("verdict_get_market", process.env.ID ? { id: Number(process.env.ID) } : {}));
  } finally {
    client.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
