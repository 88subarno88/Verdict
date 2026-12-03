// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The part of GuardedVault that VerdictMarket uses. The market is set
///         as the vault's agent, so the pre-hackathon vault needs no changes.
interface IGuardedVault {
    function sellHbar(uint256 amountIn, uint256 minOut, string calldata reason) external returns (uint256 out);

    function buyHbar(uint256 amountIn, uint256 minOut, string calldata reason) external returns (uint256 out);

    function balances() external view returns (uint256 hbar, uint256 stableAmount);
}
