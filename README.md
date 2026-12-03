# Verdict

Pre-hackathon base: **GuardedVault**, a Hedera testnet vault that a trading agent can operate only inside hard on-chain limits. A rule-based DCA keeper runs real swaps on SaucerSwap.

During ETHGlobal Agentic Markets this becomes **Verdict**: every consequential agent action has to pass a forecasting market first. See [PLAN.md](PLAN.md).

## Before vs during the hackathon

| | Status |
|---|---|
| **Before (tag `pre-hackathon`)** | `GuardedVault.sol` (per-trade cap, rolling 24h cap, cooldown, slippage vs on-chain quote, pause, owner/agent roles, HTS association), 11 unit tests, deploy script, rule-based DCA keeper on SaucerSwap V1 testnet |
| **During (Dec 3–10)** | **Dec 3:** [`VerdictMarket.sol`](contracts/VerdictMarket.sol) (propose → forecast → close → execute or refund → resolve → claim; calibration-weighted aggregation, confidence-scaled trade size, quadratic scoring-rule payouts, fast lane), [`ForecasterRegistry.sol`](contracts/ForecasterRegistry.sol) (Brier-skill calibration weights), [`PriceOracle.sol`](contracts/PriceOracle.sol), 13 new tests incl. the whale attack.<br>**Dec 4:** deployed to Hedera testnet and made the market the vault's agent; **new Hedera service: HCS audit trail** ([`runner/hcs.ts`](runner/hcs.ts)); keeper running the full life cycle ([`runner/keeper.ts`](runner/keeper.ts)); Quant forecaster (EWMA volatility + reflection-principle barrier probability, [`runner/forecasters/quant.ts`](runner/forecasters/quant.ts)) with 5 tests incl. a Monte Carlo check; first two markets settled end to end on testnet. _Next: Claude Strategist, Analyst and Contrarian; dashboard…_ |

## Live on Hedera testnet

| | Link |
|---|---|
| GuardedVault | [`0x13bdd96dE4534c1778102fBa0dA9ADac0b933DcA`](https://hashscan.io/testnet/contract/0x13bdd96dE4534c1778102fBa0dA9ADac0b933DcA) |
| USDC association | [tx](https://hashscan.io/testnet/transaction/0x8bf31ec0535f8e5340f719ed676d2ebee1bcb67325eeb8cc8dd5c54ec608f938) |
| Funded with 300 HBAR | [tx](https://hashscan.io/testnet/transaction/0x576363c342ac0474c3bba148ba322728fd27ab1a3a9c244c7789e99ff69934a6) |
| DCA #1: sold 20 HBAR → 50.41 USDC on SaucerSwap | [tx](https://hashscan.io/testnet/transaction/0x5cc3bb1e029d95b2f498fa5b85e0264f66cf461967f8f1e2a160e4b097ddb481) |
| DCA #2: bought 1.97 HBAR with 5 USDC on SaucerSwap | [tx](https://hashscan.io/testnet/transaction/0x009528d3abcf0acb4b0899386c9edc75fe0514e1783916eb7ad9b57e07801c6f) |

Every keeper trade is listed in [`deployments/dca-log.jsonl`](deployments/dca-log.jsonl).

### Verdict (deployed Dec 4)

| | Link |
|---|---|
| VerdictMarket (the vault's agent) | [`0x1EdDdEdb317FAf77B8076107330670d4C9211b16`](https://hashscan.io/testnet/contract/0x1EdDdEdb317FAf77B8076107330670d4C9211b16) |
| ForecasterRegistry | [`0x17C0a020B2adda4D6F1368158B5b8064D743c6e0`](https://hashscan.io/testnet/contract/0x17C0a020B2adda4D6F1368158B5b8064D743c6e0) |
| PriceOracle | [`0x967ADf58e5c3b74f672a38797DdB50b93Fdc0C46`](https://hashscan.io/testnet/contract/0x967ADf58e5c3b74f672a38797DdB50b93Fdc0C46) |
| **HCS audit topic** (every price sample, proposal, forecast, decision, swap, resolution, payout) | [`0.0.11714070`](https://hashscan.io/testnet/topic/0.0.11714070) |
| Market #1: sell ≤30 HBAR. Quant p=0.97 → approved at 26.4 HBAR → swapped → within the 1% budget → paid | [swap](https://hashscan.io/testnet/transaction/0x5569693a7075ce10156dd6794d95c78609c323cf463cbe3a881fb853d5da2787) · [resolve](https://hashscan.io/testnet/transaction/0xb85df98ebbc6e5231e4106a80c1413449f50cffa83a56593c0ccbbb2b8fa851c) |
| Market #2: buy with ≤5 USDC. Quant p=0.896 (HBAR exposure → 97%) → approved at only 2.91 USDC → swapped → within budget | [swap](https://hashscan.io/testnet/transaction/0xf2eff55e908613d6baa237537bd25a2bef231ca158dc3eae450bde2e80774f61) · [resolve](https://hashscan.io/testnet/transaction/0xdc8aff540676df7c4d645a302bafd2e84aee7421f8fd1ea194419ff73f0d04d0) |

Every market step is also in [`deployments/verdict-log.jsonl`](deployments/verdict-log.jsonl) with its HCS sequence number.

**Price oracle (disclosed trust):** the keeper reads HBAR/USD from CoinGecko, publishes each sample to the HCS topic, and cites the sequence number on-chain. Resolution uses the lowest HCS sample in the horizon, so anyone can recompute it from the mirror node. (Pyth is deployed on Hedera testnet, but its Hermes update service now needs an API key.)

## Quick start

```bash
nvm use            # Node 24
npm install
npm test           # local unit tests (mock router)

cp .env.example .env   # add a Hedera TESTNET ECDSA key from https://portal.hedera.com
npm run deploy:testnet # deploys, associates USDC, funds the vault with HBAR
npm run dca            # one DCA step; LOOP_MINUTES=10 npm run dca to keep running
```

The deployment addresses are written to `deployments/hederaTestnet.json`, and each DCA trade is appended to `deployments/dca-log.jsonl` with its HashScan link.

## How the vault protects funds

The keeper (later, the AI agent) can only call `sellHbar` / `buyHbar`. The contract itself rejects:
- a trade above `maxHbarPerTrade` / `maxStablePerTrade`
- a trade that pushes the rolling 24h volume past `maxHbarPerDay` / `maxStablePerDay`
- a trade inside the `cooldown`
- a `minOut` looser than `maxSlippageBps` below the router's own on-chain `getAmountsOut` quote
- any trade while paused, or from anyone except the agent or owner

Only the owner can change limits or withdraw.

## Testnet details

| | Hedera ID | EVM |
|---|---|---|
| SaucerSwap V1 RouterV3 | 0.0.19264 | `0x0000000000000000000000000000000000004b40` |
| WHBAR token | 0.0.15058 | `0x0000000000000000000000000000000000003ad2` |
| USDC (testnet, 6 dp) | 0.0.5449 | `0x0000000000000000000000000000000000001549` |

The testnet pool price is not the real market price (about 2.5 USDC/HBAR on testnet).
