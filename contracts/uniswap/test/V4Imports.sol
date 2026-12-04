// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Pulls Uniswap v4 core and its test routers into the Hardhat build, for local
// tests only. On testnets the official PoolManager / PoolSwapTest /
// PoolModifyLiquidityTest deployments are used.
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {TestERC20} from "@uniswap/v4-core/src/test/TestERC20.sol";
