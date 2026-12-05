# Feedback on building with Uniswap v4

From building [`VerdictHook`](contracts/uniswap/VerdictHook.sol), a `beforeSwap` hook that lets an agent swap only with a signed approval from a forecasting market. Built with Hardhat 2 + ethers 6, `@uniswap/v4-core@1.0.2` from npm, tested locally against a real v4 `PoolManager` and on a fork of Unichain Sepolia (live Unichain Sepolia run pending testnet ETH; transactions will be listed in the README).

## What worked well
- **The deployments page** lists `PoolSwapTest` and `PoolModifyLiquidityTest` for every testnet. Being able to use Uniswap's own routers instead of writing an unlock-callback router saved real time. The `.md` version of the page (`/docs/protocols/v4/deployments.md`) was easy to read from scripts.
- **The hook interface is small and clear.** `beforeSwap` gets everything a policy check needs: the pool key, `zeroForOne`, the signed `amountSpecified` and free-form `hookData`. A policy hook needs no deltas and no custom accounting.
- **Hook reverts are wrapped with context** (`WrappedError(target, selector, reason, details)`), so a rejected swap still carries the hook's own reason (`OverBudget`, `NoVerdict`, …).

## Friction, with suggestions
1. **`@uniswap/v4-core` on npm doesn't work out of the box with Hardhat.** `ProtocolFees.sol` imports `solmate/src/auth/Owned.sol`, but the package's `lib/solmate` is an empty submodule folder. We had to `npm i solmate` separately. *Suggestion:* list `solmate` as a dependency, or vendor `Owned` the way other files are vendored.
2. **`PoolManager.sol` pins `pragma solidity 0.8.26` and needs via-IR.** In Hardhat that means a per-file compiler override and `allowUnlimitedContractSize` for local tests (the contract is over 24 KB without the production optimizer settings). *Suggestion:* a short "local testing with Hardhat" note, or a prebuilt artifact in the npm package (there is an `out/` folder, but it isn't documented as usable).
3. **Mining the hook address in TypeScript.** `HookMiner` lives in v4-periphery's Solidity test utils, which is fine for Foundry. For TS deploy scripts we wrote our own CREATE2 loop ([`runner/v4.ts`](runner/v4.ts)). *Suggestion:* a tiny TS helper in the SDK (`mineHookAddress(deployer, initCode, flags)`).
4. **`WrappedError` isn't in the ABIs most tools see.** Hardhat printed "reverted with an unrecognized custom error (0x90bfb865…)" for a hook revert; we decode it by hand ([`runner/attest.ts`](runner/attest.ts) `decodeGateError`). *Suggestion:* declare `WrappedError` in `IPoolManager` so it lands in the ABI, and document the nesting (the hook's reason is inside `reason`).
5. **Hooks can't see who started the swap.** `sender` is the router (`PoolSwapTest` here), so a hook that authorises *an agent* has two choices: `tx.origin` (what we did, and documented why), or trusting a router-specific `msgSender()`. v4-periphery's routers expose `msgSender()`, but `PoolSwapTest` does not, and there is no common interface a hook can rely on. *Suggestion:* a standard `IMsgSender` that every Uniswap router, test routers included, implements.
6. **`PoolModifyLiquidityTest.modifyLiquidity` is overloaded,** so ethers v6 needs the full signature string. A minor point, but the first thing a TS user hits.
7. **Exact-input vs exact-output in `beforeSwap`.** Our hook caps the *input*, which is only known up front for exact-input swaps, so we refuse exact-output ones. A note in the hooks docs on how to bound the input of an exact-output swap (in `afterSwap`, via the delta) would help policy-hook authors.

## Would we build on v4 again?
Yes. A hook gives exactly what a guarded agent needs: the venue itself refuses an unapproved trade, so the agent's code doesn't have to be trusted.
