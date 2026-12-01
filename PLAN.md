# Verdict: plan (v2, 2026-12-01)

> **AI agents shouldn't be trusted, they should be *priced*.** Before a DeFi agent moves money,
> independent forecasters (a volatility model, Claude analysts, humans) stake on whether the action
> breaks the owner's risk budget. The action runs only if the market is confident; its size grows with
> that confidence. Wrong forecasters lose their stake, and every step is recorded on Hedera.

Event: ETHGlobal Agentic Markets, async, Dec 3–10 2026. Applications close Dec 2, 12:00pm.
Targets: Hedera *Smartest DeFi Agent* ($7k), *Built on Hedera* (Continuity, shared $1k), Tachi ($1.75k), plus ENS **or** Uniswap (decide Dec 3). Max 3 sponsor SDKs.

## 0. Open risks (settle first)
- [ ] Hedera/ETHGlobal Discord: can a Continuity entry win Smartest DeFi Agent and Tachi? If no, or no answer by the deadline → apply as a **normal** project.
- [ ] Check the application deadline's timezone.
- [x] SaucerSwap testnet works (checked 2026-12-01): RouterV3 `0.0.19264` quotes 100 HBAR → ~252 USDC through the V1 pool `0.0.2661044` (~324k USDC / 128k HBAR). The testnet price is **not** the real market price; the vault is valued with an oracle price.

## 1. What's different from earlier projects
| Project | What it does |
|---|---|
| AgentGuard-style firewalls | static rules |
| Agent Insure | pays out *after* a loss |
| **Verdict** | prices the risk **before** the action. An attacker has to fool a market of independent forecasters, not one prompt. |

## 2. Architecture
```
          ┌──────────── Laptop runner (Node/TS) ─────────────┐
 news +   │ Strategist (Claude Sonnet) ──proposes──┐          │
 prices ─▶│                                         ▼          │
          │ Forecasters:  Quant (pure maths, no LLM)            │
          │               Analyst (Claude Haiku, news)          │──▶ HCS topic (audit)
          │               Contrarian (Claude Haiku)             │
          │ Keeper: close → execute → resolve                    │
          └──────┬───────────────────────────────────────────────┘
                 ▼ Hedera testnet (EVM, chainId 296)
   VerdictMarket ──approval──▶ GuardedVault ──swap──▶ SaucerSwap V1 router
        │                         ▲
   ForecasterRegistry        PriceOracle (Pyth on Hedera if a testnet feed exists,
   (calibration)               else a signed reporter + HCS; disclosed)
                 └──signed Verdict attestation──▶ Tachi (Signet EVM) VerdictGatedVault
   Web (Next.js): Trading Floor · decision cards · Bet · Simulator
```

### Contracts
- **GuardedVault** (base, already built): HBAR + USDC (HTS), hard limits on per-trade size, rolling 24h cap, cooldown, and slippage against the on-chain quote; pause; agent/owner roles. *During the event:* add a `gate` so `execute(marketId)` only runs with an approved verdict, with the size set by the market.
- **VerdictMarket**: `propose(actionHash, params, horizon, maxDD)` · `forecast(p, stake)` (humans use the same call) · `close` → `execute` | `refundAll` · `resolve(minPrice, hcsSeqRef)` · `claim`.
- **ForecasterRegistry**: running Brier score per forecaster → calibration weight `c`. New forecasters start with a low `c`, which is the defence against a whale.
- **PriceOracle**: Pyth or a signed reporter; every price sample is mirrored to HCS.

### The maths
- Aggregate: `P = Σ sᵢcᵢpᵢ / Σ sᵢcᵢ`. Requires a quorum: at least 2 forecasters and a minimum total stake.
- Decide: if `P ≥ θ` (owner's risk slider), execute with `size = max·(P−θ)/(1−θ)`. Otherwise refund every stake.
- Only executed actions are settled. This is the conditional (futarchy) part.
- Settle (quadratic proper scoring rule): `scoreᵢ = 1 − (pᵢ − o)²` and `payoutᵢ = sᵢ·(1 + k·(scoreᵢ − stake-weighted mean score))` with k ≤ 1. Payouts add up exactly to the total staked and are never negative. A small owner subsidy per decision is split in proportion to stake × score.
- Question: *"Does the vault stay within max drawdown X% over horizon H if this is executed?"* o = 1 if yes.
- Quant forecaster (no LLM): EWMA volatility σ. The barrier is `b = S·(1 − X/exposure)`, and `P(breach) ≈ 2·Φ(ln(b/S)/(σ√H))`, so `p = 1 − P(breach)`.
- Outcome check: the keeper samples the price into HCS. Resolution uses the lowest price in the window and cites the HCS sequence numbers.

## 3. LLM = Claude Code headless (the user's subscription, not the API)
`runner/llm.ts` → `decide(role, input, zodSchema, {model})`:
- `spawn("claude", [...args])` with an **argument array, never a shell string**: `-p --tools "" --strict-mcp-config --no-session-persistence --system-prompt <role> --json-schema <schema> --output-format json [--model haiku|sonnet]`
- cwd = empty `runner/.llm-sandbox/`. Read `structured_output`, validate with zod, 60s timeout, 1 retry.
- Cache by a hash of the input in `cache/llm/`.
- Strategist = Sonnet; Analyst/Contrarian = Haiku; Quant = no LLM.
- Budget: ~10–20 calls/hour in live mode, since it shares limits with building.
- No public page triggers the LLM.
- `--bare` needs an API key, so don't use it.
- README: "LLM: Claude via Claude Code headless; pluggable adapter."

## 4. Scope
**MUST:**
1. Market, vault and registry contracts with tests, on testnet.
2. The full loop: propose → 3 forecasters → real SaucerSwap swap or refund → resolve → payouts.
3. An HCS audit trail (Agent Kit `HcsAuditTrailHook` plus our own messages under 1KB).
4. A dashboard with "why approved / blocked" cards.

**SHOULD:**
5. The Trading Floor live view and replay.
6. Attack demos: prompt injection, and the whale.
7. The simulator on anonymised data: gated vs ungated, max drawdown, block rate, Brier, **money saved AND money missed**. Quant on full history; Claude on a 200–300 decision sample.
8. The ghost vault counter.
9. The Bet button (HashPack/MetaMask).

**COULD:**
10. A `verdictPlugin()` for Hedera Agent Kit v4.
11. Tachi: a VerdictGatedVault that verifies ECDSA attestations `(marketId, actionHash, size, expiry)` and shows one allowed and one rejected action.
12. ENS subnames for forecasters, with calibration in text records.
13. ERC-8004/HCS-14 identity; a lessons-learned loop.

**Cut order if behind:** ENS → Tachi → plugin. Never cut the full loop, the decision cards or the injection demo.

## 5. Timeline
| Day | Work |
|---|---|
| Dec 1 | Discord question · repo · GuardedVault + tests ✅ · SaucerSwap check ✅ · get a testnet account |
| Dec 2 (before noon) | Deploy base · run DCA a few times · README · user commits and tags `pre-hackathon` · **apply** |
| Dec 3 | Read the ENS/Uniswap details · VerdictMarket + Registry + tests |
| Dec 4 | Oracle, keeper, execute/resolve/claim on testnet · Quant · HCS |
| Dec 5 | `llm.ts`, Strategist, Analyst, Contrarian · **full loop live** |
| Dec 6 | Web: Floor, cards, Bet |
| Dec 7 | Simulator (LLM sample overnight) · rehearse the attacks |
| Dec 8 | Plugin + Tachi |
| Dec 9 | SEED finale; bug fixes only |
| Dec 10 | Video, README, submit early |

## 6. Demo video (~3.5 min)
1. Problem.
2. Live Floor: proposal → stakes → executed → HashScan link.
3. Injection attack blocked, with the reason; then the whale attack.
4. Settlement and calibration update on HCS.
5. Simulator chart, including money missed.
6. `verdictPlugin()` one-liner and the Tachi reject.

## 7. Known limits (disclose them)
- Trusted pieces: the oracle reporter, the keeper and the attestation signer.
- Thin forecaster set (seeded by house agents; the market is open to anyone).
- Selection bias: only executed actions are scored.
- The laptop runner: everything is recorded and the dashboard reads from HCS.
- The testnet pool price is off-market; risk is measured with the oracle price.

## 8. Hedera notes
- Inside contracts, HBAR is **tinybars (8 dp)**. JSON-RPC `tx.value` is 18 dp, and the relay converts it.
- The vault must `associateToken` USDC through `0x167` before it can receive it (`associateStable()`).
- Use the WHBAR **token** `0.0.15058` in swap paths, not the contract `0.0.15057`.
- Set explicit gas limits for HTS-touching calls. Measured: an HTS `approve` from the vault costs about 705k gas, and a USDC→HBAR swap failed with INSUFFICIENT_GAS at 1.5M. Use 4M for swaps. Debug reverts with mirror node `/api/v1/contracts/results/<hash>/actions`.
- HCS messages max ~1KB.
- Addresses: Router V1 `0.0.19264` = `0x…4b40`, WHBAR token `0.0.15058` = `0x…3ad2`, USDC `0.0.5449` = `0x…1549` (6 dp).
