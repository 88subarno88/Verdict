// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {VerdictGate, Verdict} from "../attest/VerdictGate.sol";
import {MiniPool, MiniToken} from "./MiniAmm.sol";

/// @title VerdictGatedVault
/// @notice A vault on Tachi (EVM on Bitcoin signet) whose agent can trade only
/// what a Verdict market on Hedera approved. Every trade needs a signed Verdict
/// for this vault and chain: right side, unexpired, by this agent, within the
/// approved size. Anything else reverts with the reason (BadSignature, Expired,
/// WrongSide, WrongAgent, OverBudget), and Tachi records the reverted transaction.
contract VerdictGatedVault is VerdictGate {
    address public immutable owner;
    address public immutable agent;
    MiniPool public immutable pool;

    event Traded(uint256 indexed marketId, bool sellRisk, uint256 amountIn, uint256 amountOut);

    error NotAgent();
    error NotOwner();

    constructor(address attester_, address agent_, MiniPool pool_) VerdictGate(attester_) {
        owner = msg.sender;
        agent = agent_;
        pool = pool_;
    }

    /// @notice Trade on the pool, if a Verdict approved it. sellRisk = pay the risk asset in.
    function trade(Verdict calldata v, bytes calldata sig, bool sellRisk, uint256 amountIn, uint256 minOut)
        external
        returns (uint256 out)
    {
        if (msg.sender != agent) revert NotAgent();
        _useVerdict(v, sig, sellRisk ? 1 : 0, msg.sender, amountIn);
        MiniToken tIn = sellRisk ? pool.token0() : pool.token1();
        tIn.approve(address(pool), amountIn);
        out = pool.swap(sellRisk, amountIn, minOut, address(this));
        emit Traded(v.marketId, sellRisk, amountIn, out);
    }

    function withdraw(MiniToken token, address to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        require(token.transfer(to, amount), "transfer");
    }
}
