// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Subset of the SaucerSwap V1 router (a Uniswap V2 fork; "ETH" = HBAR).
interface IUniswapV2Router02Like {
    function getAmountsOut(uint256 amountIn, address[] calldata path)
        external
        view
        returns (uint256[] memory amounts);

    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory amounts);

    function swapExactTokensForETH(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}
