# Verdict: plan (written 2026-12-01; architecture and maths updated for the v2 contracts on 2026-12-05)

> **AI agents shouldn't be trusted, they should be *priced*.** Before a DeFi agent moves money,
> independent forecasters (a volatility model, Claude analysts, humans) stake on whether the action
> breaks the owner's risk budget. The action runs only if the market is confident; its size grows with
> that confidence. Wrong forecasters lose their stake, and every step is recorded on Hedera.

Event: ETHGlobal Agentic Markets, async, Dec 3–10 2026. Applications close Dec 2, 12:00pm.
Targets (decided Dec 3; three sponsors, the maximum): **Hedera** *Smartest DeFi Agent* ($7k) + *Built on Hedera* (Continuity, shared $1k); **Uniswap** *Build with Uniswap*, Continuity-only ($2k, two $1k winners); **Tachi** ($1.75k). ENS dropped: it needs ENSv2 names and a live demo link, and isn't core to Verdict.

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

## 2. Architecture (as built, v2)
```
          ┌──────────── Runner (Node/TS, the operator's machine) ───────────┐
 CoinGecko│ Strategist (Claude Sonnet) ── propose(side, max, hash) ──┐       │
 Binance ─▶ Forecasters: Quant (maths, no LLM)                        │       │
 fapi     │              Analyst, Contrarian (Claude Haiku; BTC, funding,  │──▶ HCS topic (every step,
          │              OI, time, proposal text; not σ)                  │      price samples, reasons)
          │ Keeper: price → oracle · close · execute · resolve · record   │
          │ Attester: signs approved markets as EIP-712 Verdicts          │
          └──────┬────────────────────────────────────────────────────────┘
                 ▼ Hedera testnet (EVM, chainId 296)
   VerdictMarketV2 (the vault's only agent) ──trade──▶ GuardedVault ──swap──▶ SaucerSwap V1
        │   ▲                                   (hard limits stay on)
        │   └── PriceOracle (CoinGecko via a reporter; each sample cited by HCS seq)
        └── ForecasterRegistryV2 (consensus-relative track records, trusted list, newcomer status)
   Verdict (chain, market, id, side, size, expiry, agent) ──┬─▶ Uniswap v4 VerdictHook (Unichain Sepolia)
                                                            └─▶ Tachi VerdictGatedVault (Bitcoin signet EVM)
   Web (Vite + React, static on Vercel): reads Hashio + mirror node; Bet button; never calls an LLM
```

### Contracts
- **GuardedVault** (the pre-hackathon base, unchanged): HBAR + USDC (HTS), per-trade cap, 24h cap, cooldown, slippage against the on-chain quote, pause, agent/owner roles. The market became its agent with `setAgent`, so the vault itself never changed.
- **VerdictMarketV2**: `propose` · `forecast(id, p)` (humans use the same call) · `close` (fresh oracle price; snapshots the vault and the full hypothetical trade; approves, blocks or refunds) · `execute(id, minOut)` within `execWindow` · `resolve(id, minPrice, hcsSeqFrom, hcsSeqTo)` after the horizon, approved or blocked · `recordForecasts` (anyone) · `claim` · `abandon` (anyone, after `resolveGrace`) · `reclaimSubsidy` · `fastTrade` (small trades, limited per day).
- **ForecasterRegistryV2**: `weight = clamp(s₀ + κ·Σ stake·(Brier(consensus) − Brier(p)) / (priorStake + Σ stake))`; a wallet is a newcomer until `veteranStake` of resolved stake, unless the owner trusts it.
- **PriceOracle**: a reporter pushes CoinGecko prices; every sample is on HCS.

### The maths (v2)
- Aggregate: `P = Σ wᵢpᵢ / Σ wᵢ` with `wᵢ = min(stakeᵢ, influenceCap) · cᵢ`; newcomers together are scaled down to at most `newcomerShareBps` of the total weight. Quorum: `minForecasters`, a minimum total stake, and some established weight.
- Decide: `P ≤ θ` → blocked. Otherwise `size = max · min(1, (P − θ)/(fullSize − θ))`. With `derisk`, sells (which only lower HBAR exposure) run at full size given quorum.
- Question: *"With the FULL proposed trade done at close, does the vault stay within max drawdown X% over H?"* Every market with quorum is settled, executed or not (counterfactual), so the forecast can't change its own outcome and blocks are scored too.
- Settle: `scoreᵢ = 1 − (pᵢ − o)²`; `payoutᵢ = sᵢ·(1 + k·(scoreᵢ − Σ sⱼscoreⱼ / Σ sⱼ))` (Lambert et al.'s weighted-score wagering mechanism: strictly proper, budget-balanced, never negative for k ≤ 1) plus `subsidy · countedᵢ · scoreᵢ / Σ countedⱼ`.
- Quant (no LLM): EWMA σ; barrier `b = S·(1 − X/exposure)`; `P(breach) = 2·Φ((ln(b/S) − β·σ·√Δt)/(σ√H))` (the discrete minimum sits further from the barrier) with β = 0.5826 (Broadie–Glasserman–Kou) for Δt = 120 s sampling; `p = 1 − P(breach)`, clamped to [0.01, 0.99].
- Outcome check: the keeper samples the price into HCS every 2 minutes. Resolution uses the lowest price in [close, close + H] and cites the HCS sequence range; gaps are backfilled from CoinGecko and published first.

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
11. **Shared attestation:** after a market approves, the keeper signs `(marketId, actionHash, size, expiry, chainId, consumer)` with ECDSA. One verifier library is used by both 12 and 13.
12. **Uniswap:** a v4 hook `VerdictHook` on a Uniswap v4 testnet. An agent's swap through the hooked pool passes only with a valid attestation in `hookData`, and the swap size must be ≤ the approved size. Show an allowed swap and a rejected one. Also needs `FEEDBACK.md` + the Uniswap feedback form, and the README pointing to the hook's lines.
13. **Tachi:** a VerdictGatedVault on Signet that accepts actions only with a valid attestation; show one allowed and one rejected (bad signature, expired, or BLOCKED verdict).
13. ERC-8004/HCS-14 identity; a lessons-learned loop.

**Cut order if behind:** plugin → Tachi → Uniswap. Sponsor prizes are kept over the plugin. Never cut the full loop, the decision cards or the injection demo.

## 5. Timeline
| Day | Work |
|---|---|
| Dec 1 | Discord question · repo · GuardedVault + tests ✅ · SaucerSwap check ✅ · get a testnet account |
| Dec 2 (before noon) | Deploy base · run DCA a few times · README · user commits and tags `pre-hackathon` · **apply** |
| Dec 3 | Sponsors decided (Hedera + Uniswap + Tachi) · VerdictMarket + Registry + tests ✅ |
| Dec 4 | Oracle, keeper, execute/resolve/claim on testnet · Quant · HCS ✅ (oracle = CoinGecko via HCS; Pyth's Hermes needs a key) |
| Dec 5 | `llm.ts`, Strategist, Analyst, Contrarian · **full loop live** ✅ (quorum 2; Strategist gets an on-chain `whatIf` exposure table because the testnet pool is off-market) |
| Dec 6 | Web: Floor, cards, Bet ✅ (built Dec 4: static Vite + React in `web/`, reads mirror node + Hashio directly) |
| Dec 7 | Simulator (LLM sample overnight) · rehearse the attacks ✅ (built Dec 4) |
| Dec 8 | Attestation signer + Uniswap v4 VerdictHook + Tachi vault (plugin if time) · built + tested Dec 4 ✅; testnet runs wait on gas (Unichain Sepolia ETH, signet sats) |
| Dec 9 | SEED finale; bug fixes only |
| Dec 10 | Video, README, submit early |

## 6. Demo video (~3.5 min)
1. Problem.
2. Live Floor: proposal → stakes → executed → HashScan link.
3. Injection attack blocked, with the reason; then the whale attack.
4. Settlement and calibration update on HCS.
5. Simulator chart, including money missed.
6. The same verdict travels: the Uniswap hook and the Tachi vault each accept an approved action and reject an unapproved one.

## 7. Known limits (disclose them)
- Trusted pieces: the oracle reporter, the keeper, the resolver and the attestation signer (one key today).
- Thin forecaster set (seeded by house agents the owner marks as trusted; the market is open to anyone).
- ~~Selection bias: only executed actions are scored.~~ Fixed in v2 by counterfactual settlement.
- The drawdown ignores the trade's own price impact (the testnet pool is off-market).
- The laptop runner: everything is recorded and the dashboard reads from HCS.
- The testnet pool price is off-market; risk is measured with the oracle price.

## 8. Hedera notes
- Inside contracts, HBAR is **tinybars (8 dp)**. JSON-RPC `tx.value` is 18 dp, and the relay converts it.
- The vault must `associateToken` USDC through `0x167` before it can receive it (`associateStable()`).
- Use the WHBAR **token** `0.0.15058` in swap paths, not the contract `0.0.15057`.
- Set explicit gas limits for HTS-touching calls. Measured: an HTS `approve` from the vault costs about 705k gas, and a USDC→HBAR swap failed with INSUFFICIENT_GAS at 1.5M. Use 4M for swaps. Debug reverts with mirror node `/api/v1/contracts/results/<hash>/actions`.
- HCS messages max ~1KB.
- Addresses: Router V1 `0.0.19264` = `0x…4b40`, WHBAR token `0.0.15058` = `0x…3ad2`, USDC `0.0.5449` = `0x…1549` (6 dp).
