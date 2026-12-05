// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {VerdictGate, Verdict} from "../attest/VerdictGate.sol";

/// @title VerdictHook
/// @notice A Uniswap v4 hook that lets an agent swap in its pool only with a
/// signed Verdict: a forecasting market on Hedera approved this trade, in this
/// direction, at most this size. Liquidity providers are not gated.
///
/// hookData = abi.encode(Verdict, signature). Swaps must be exact-input, so the
/// input is known before the swap; it is checked against what is left of the
/// approved size and recorded, so one approval cannot be replayed.
///
/// The agent is bound to tx.origin: a router (PoolSwapTest, Universal Router)
/// is msg.sender here and hides the caller. tx.origin is only used to say *who*
/// may use an approval; the tokens are still paid by whoever the router charges.
/// Only routers the owner allows may swap, so an arbitrary contract the agent
/// happens to call can't spend the agent's approvals through its own router.
///
/// Scope (disclosed): the hook gates THIS pool. An agent that holds its own keys
/// could trade the same pair elsewhere; to bind the agent itself, its funds must
/// sit in a contract whose only trade path is gated (as VerdictGatedVault does).
contract VerdictHook is IHooks, VerdictGate {
    IPoolManager public immutable poolManager;
    /// @notice the asset whose exposure the market priced (side 0 = buy it, 1 = sell it)
    Currency public immutable risk;
    address public immutable owner;
    mapping(address => bool) public allowedRouter;

    event RouterSet(address indexed router, bool allowed);

    error NotOwner();
    error RouterNotAllowed(address router);
    error NotPoolManager();
    error ExactInputOnly();
    error NotRiskPool();
    error HookNotImplemented();

    constructor(IPoolManager poolManager_, address attester_, Currency risk_, address owner_, address router_)
        VerdictGate(attester_)
    {
        poolManager = poolManager_;
        risk = risk_;
        owner = owner_; // the hook is deployed through CREATE2, so msg.sender is the deployer contract
        allowedRouter[router_] = true;
        emit RouterSet(router_, true);
        Hooks.validateHookPermissions(
            this,
            Hooks.Permissions({
                beforeInitialize: false,
                afterInitialize: false,
                beforeAddLiquidity: false,
                afterAddLiquidity: false,
                beforeRemoveLiquidity: false,
                afterRemoveLiquidity: false,
                beforeSwap: true,
                afterSwap: false,
                beforeDonate: false,
                afterDonate: false,
                beforeSwapReturnDelta: false,
                afterSwapReturnDelta: false,
                afterAddLiquidityReturnDelta: false,
                afterRemoveLiquidityReturnDelta: false
            })
        );
    }

    function setRouter(address router, bool allowed) external {
        if (msg.sender != owner) revert NotOwner();
        allowedRouter[router] = allowed;
        emit RouterSet(router, allowed);
    }

    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        external
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        if (!allowedRouter[sender]) revert RouterNotAllowed(sender);
        if (params.amountSpecified >= 0) revert ExactInputOnly();
        bool riskIs0 = Currency.unwrap(key.currency0) == Currency.unwrap(risk);
        if (!riskIs0 && Currency.unwrap(key.currency1) != Currency.unwrap(risk)) revert NotRiskPool();
        if (hookData.length == 0) revert NoVerdict();

        (Verdict memory v, bytes memory sig) = abi.decode(hookData, (Verdict, bytes));
        // selling the risk asset = paying it in: zeroForOne when risk is currency0
        uint8 side = params.zeroForOne == riskIs0 ? 1 : 0;
        _useVerdict(v, sig, side, tx.origin, uint256(-params.amountSpecified));
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    // Only beforeSwap is enabled in the address flags; the PoolManager never calls the rest.
    function beforeInitialize(address, PoolKey calldata, uint160) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, int128)
    {
        revert HookNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }
}
