import { expect } from "chai";
import { ethers } from "ethers";
import { AgentMode } from "@hashgraph/hedera-agent-kit";
import { verdictPlugin, verdictPluginToolNames } from "../plugin/verdict-plugin";
import { actionHashOf } from "../runner/proposals";

const cfg = {
  market: "0x8398B8eF07C5E8821D3FFD32B07Ea4A90c79a27b",
  vault: "0x13bdd96dE4534c1778102fBa0dA9ADac0b933DcA",
  oracle: "0x967ADf58e5c3b74f672a38797DdB50b93Fdc0C46",
  topicId: "0.0.11745881",
};

describe("Hedera Agent Kit plugin", () => {
  const tools = verdictPlugin(cfg).tools({});
  const byName = (m: string) => tools.find((t) => t.method === m)!;

  it("exposes two queries and two transactions, and nothing that trades the vault", () => {
    expect(tools.map((t) => t.method)).to.deep.equal(Object.values(verdictPluginToolNames));
    expect(tools.map((t) => t.toolType)).to.deep.equal(["query", "transaction", "query", "transaction"]);
    expect(tools.some((t) => /swap|execute|withdraw/.test(t.method))).to.equal(false);
  });

  it("validates what an LLM may pass", () => {
    const propose = byName("verdict_propose_trade").parameters;
    expect(propose.safeParse({ side: "buy", amount: 5, reason: "rebalance toward 40% HBAR" }).success).to.equal(true);
    expect(propose.safeParse({ side: "short", amount: 5, reason: "rebalance toward 40% HBAR" }).success).to.equal(false);
    expect(propose.safeParse({ side: "buy", amount: -1, reason: "rebalance toward 40% HBAR" }).success).to.equal(false);
    expect(propose.safeParse({ side: "buy", amount: 5, reason: "x" }).success).to.equal(false);
    const fc = byName("verdict_forecast").parameters;
    expect(fc.safeParse({ id: 1, probability: 1.2, stakeHbar: 2 }).success).to.equal(false);
    expect(fc.safeParse({ id: 1, probability: 0.7, stakeHbar: 2 }).success).to.equal(true);
  });

  it("refuses to build transactions outside autonomous mode", async () => {
    const out = await byName("verdict_propose_trade").execute(null as never, { mode: AgentMode.RETURN_BYTES }, { side: "buy", amount: 5, reason: "rebalance toward 40% HBAR" });
    expect(out.raw.status).to.equal("ERROR");
    expect(out.humanMessage).to.match(/AUTONOMOUS/);
  });

  it("hashes proposals exactly as the keeper and the dashboard verify them", () => {
    // the plugin formats amounts without trailing zeros, then uses the shared canonical hash
    const p = { side: "buy" as const, amount: "5", reason: "rebalance", by: "agent-kit" };
    expect(actionHashOf(p)).to.equal(ethers.id(JSON.stringify({ side: "buy", amount: "5", reason: "rebalance", by: "agent-kit" })));
    expect(actionHashOf({ ...p, venue: "unichain" })).to.not.equal(actionHashOf(p));
    expect(actionHashOf({ ...p, venue: "hedera" })).to.equal(actionHashOf(p));
  });
});
