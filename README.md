# Verdict

Pre-hackathon base: **GuardedVault**, a Hedera testnet vault that a trading agent can operate only inside hard on-chain limits. A rule-based DCA keeper runs real swaps on SaucerSwap.

During ETHGlobal Agentic Markets this becomes **Verdict**: every consequential agent action has to pass a forecasting market first. See [PLAN.md](PLAN.md).

## Before vs during the hackathon

| | Status |
|---|---|
| **Before (tag `pre-hackathon`)** | `GuardedVault.sol` (per-trade cap, rolling 24h cap, cooldown, slippage vs on-chain quote, pause, owner/agent roles, HTS association), 11 unit tests, deploy script, rule-based DCA keeper on SaucerSwap V1 testnet |
| **During (Dec 3–10)** | **Dec 3:** [`VerdictMarket.sol`](contracts/VerdictMarket.sol) (propose → forecast → close → execute or refund → resolve → claim; calibration-weighted aggregation, confidence-scaled trade size, quadratic scoring-rule payouts, fast lane), [`ForecasterRegistry.sol`](contracts/ForecasterRegistry.sol) (Brier-skill calibration weights), [`PriceOracle.sol`](contracts/PriceOracle.sol), 13 new tests incl. the whale attack. _Next: keeper, HCS audit trail, Quant + Claude forecasters, dashboard…_ |

## Live on Hedera testnet

| | Link |
|---|---|
| GuardedVault | [`0x13bdd96dE4534c1778102fBa0dA9ADac0b933DcA`](https://hashscan.io/testnet/contract/0x13bdd96dE4534c1778102fBa0dA9ADac0b933DcA) |
| USDC association | [tx](https://hashscan.io/testnet/transaction/0x8bf31ec0535f8e5340f719ed676d2ebee1bcb67325eeb8cc8dd5c54ec608f938) |
| Funded with 300 HBAR | [tx](https://hashscan.io/testnet/transaction/0x576363c342ac0474c3bba148ba322728fd27ab1a3a9c244c7789e99ff69934a6) |
| DCA #1: sold 20 HBAR → 50.41 USDC on SaucerSwap | [tx](https://hashscan.io/testnet/transaction/0x5cc3bb1e029d95b2f498fa5b85e0264f66cf461967f8f1e2a160e4b097ddb481) |
| DCA #2: bought 1.97 HBAR with 5 USDC on SaucerSwap | [tx](https://hashscan.io/testnet/transaction/0x009528d3abcf0acb4b0899386c9edc75fe0514e1783916eb7ad9b57e07801c6f) |

Every keeper trade is listed in [`deployments/dca-log.jsonl`](deployments/dca-log.jsonl).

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
