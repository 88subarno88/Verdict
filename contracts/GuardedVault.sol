// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IUniswapV2Router02Like} from "./interfaces/IUniswapV2Router02Like.sol";
import {IHederaTokenService, HederaResponseCodes} from "./interfaces/IHederaTokenService.sol";

/// @title GuardedVault
/// @notice A vault holding HBAR and one stable token (testnet USDC) that an
///         automated agent may trade on SaucerSwap V1, but only inside hard
///         limits the owner sets: per-trade size, rolling 24h volume, cooldown
///         and maximum slippage against the router's own on-chain quote.
/// @dev    Hedera EVM: inside contracts, HBAR amounts (msg.value, balance) are
///         in tinybars (8 decimals). SaucerSwap names HBAR functions "ETH".
contract GuardedVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    address constant HTS_PRECOMPILE = address(0x167);

    struct Limits {
        uint256 maxHbarPerTrade;   // tinybars sold per trade (HBAR -> stable)
        uint256 maxStablePerTrade; // stable units sold per trade (stable -> HBAR)
        uint256 maxHbarPerDay;     // rolling 24h cap, tinybars
        uint256 maxStablePerDay;   // rolling 24h cap, stable units
        uint32 cooldown;           // seconds between trades
        uint16 maxSlippageBps;     // vs router.getAmountsOut quote
    }

    address public owner;
    address public agent;
    bool public paused;

    IUniswapV2Router02Like public immutable router;
    address public immutable whbar;
    IERC20 public immutable stable;

    Limits public limits;
    uint64 public lastTradeAt;

    // simple 24h window accounting
    uint64 public windowStart;
    uint256 public hbarSoldInWindow;
    uint256 public stableSoldInWindow;

    event AgentSet(address indexed agent);
    event LimitsSet(Limits limits);
    event Paused(bool paused);
    event Deposited(address indexed from, uint256 hbar, uint256 stableAmount);
    event Withdrawn(address indexed to, uint256 hbar, uint256 stableAmount);
    event Traded(
        address indexed by,
        bool hbarToStable,
        uint256 amountIn,
        uint256 amountOut,
        uint256 quotedOut,
        string reason
    );

    error NotOwner();
    error NotAgent();
    error IsPaused();
    error Cooldown(uint256 readyAt);
    error TradeTooLarge(uint256 amount, uint256 max);
    error DailyCapExceeded(uint256 wouldBe, uint256 cap);
    error SlippageTooLoose(uint256 minOut, uint256 floor);
    error AssociateFailed(int64 code);
    error ZeroAddress();
    error HbarTransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyAgentOrOwner() {
        if (msg.sender != agent && msg.sender != owner) revert NotAgent();
        _;
    }

    constructor(address router_, address whbar_, address stable_, address agent_, Limits memory limits_) {
        if (router_ == address(0) || whbar_ == address(0) || stable_ == address(0)) revert ZeroAddress();
        owner = msg.sender;
        router = IUniswapV2Router02Like(router_);
        whbar = whbar_;
        stable = IERC20(stable_);
        agent = agent_;
        limits = limits_;
        windowStart = uint64(block.timestamp);
        emit AgentSet(agent_);
        emit LimitsSet(limits_);
    }

    receive() external payable {
        emit Deposited(msg.sender, msg.value, 0);
    }

    // ---------------------------------------------------------------- owner

    /// @notice Hedera only: associate the stable HTS token with this contract
    ///         so it can hold it. Call once after deploy.
    function associateStable() external onlyOwner {
        int64 code = IHederaTokenService(HTS_PRECOMPILE).associateToken(address(this), address(stable));
        if (code != HederaResponseCodes.SUCCESS && code != HederaResponseCodes.TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT) {
            revert AssociateFailed(code);
        }
    }

    function setAgent(address agent_) external onlyOwner {
        agent = agent_;
        emit AgentSet(agent_);
    }

    function setLimits(Limits calldata limits_) external onlyOwner {
        limits = limits_;
        emit LimitsSet(limits_);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit Paused(p);
    }

    function depositStable(uint256 amount) external {
        stable.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, 0, amount);
    }

    function withdraw(address payable to, uint256 hbarAmount, uint256 stableAmount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (stableAmount > 0) stable.safeTransfer(to, stableAmount);
        if (hbarAmount > 0) {
            (bool ok,) = to.call{value: hbarAmount}("");
            if (!ok) revert HbarTransferFailed();
        }
        emit Withdrawn(to, hbarAmount, stableAmount);
    }

    // ---------------------------------------------------------------- agent

    /// @notice Sell HBAR for the stable token.
    function sellHbar(uint256 amountIn, uint256 minOut, string calldata reason)
        external
        onlyAgentOrOwner
        nonReentrant
        returns (uint256 out)
    {
        uint256 quoted = _preTrade(true, amountIn, minOut);
        address[] memory path = new address[](2);
        path[0] = whbar;
        path[1] = address(stable);
        uint256[] memory amounts =
            router.swapExactETHForTokens{value: amountIn}(minOut, path, address(this), block.timestamp + 300);
        out = amounts[amounts.length - 1];
        emit Traded(msg.sender, true, amountIn, out, quoted, reason);
    }

    /// @notice Buy HBAR with the stable token (the DCA direction).
    function buyHbar(uint256 amountIn, uint256 minOut, string calldata reason)
        external
        onlyAgentOrOwner
        nonReentrant
        returns (uint256 out)
    {
        uint256 quoted = _preTrade(false, amountIn, minOut);
        address[] memory path = new address[](2);
        path[0] = address(stable);
        path[1] = whbar;
        stable.forceApprove(address(router), amountIn);
        uint256[] memory amounts =
            router.swapExactTokensForETH(amountIn, minOut, path, address(this), block.timestamp + 300);
        out = amounts[amounts.length - 1];
        emit Traded(msg.sender, false, amountIn, out, quoted, reason);
    }

    // ---------------------------------------------------------------- views

    function balances() external view returns (uint256 hbar, uint256 stableAmount) {
        return (address(this).balance, stable.balanceOf(address(this)));
    }

    function quote(bool hbarToStable, uint256 amountIn) public view returns (uint256) {
        address[] memory path = new address[](2);
        path[0] = hbarToStable ? whbar : address(stable);
        path[1] = hbarToStable ? address(stable) : whbar;
        uint256[] memory amounts = router.getAmountsOut(amountIn, path);
        return amounts[amounts.length - 1];
    }

    // ---------------------------------------------------------------- internal

    function _preTrade(bool hbarToStable, uint256 amountIn, uint256 minOut) internal returns (uint256 quoted) {
        if (paused) revert IsPaused();
        Limits memory l = limits;

        uint256 readyAt = uint256(lastTradeAt) + l.cooldown;
        if (lastTradeAt != 0 && block.timestamp < readyAt) revert Cooldown(readyAt);

        if (block.timestamp >= uint256(windowStart) + 1 days) {
            windowStart = uint64(block.timestamp);
            hbarSoldInWindow = 0;
            stableSoldInWindow = 0;
        }

        if (hbarToStable) {
            if (amountIn > l.maxHbarPerTrade) revert TradeTooLarge(amountIn, l.maxHbarPerTrade);
            uint256 wouldBe = hbarSoldInWindow + amountIn;
            if (wouldBe > l.maxHbarPerDay) revert DailyCapExceeded(wouldBe, l.maxHbarPerDay);
            hbarSoldInWindow = wouldBe;
        } else {
            if (amountIn > l.maxStablePerTrade) revert TradeTooLarge(amountIn, l.maxStablePerTrade);
            uint256 wouldBe = stableSoldInWindow + amountIn;
            if (wouldBe > l.maxStablePerDay) revert DailyCapExceeded(wouldBe, l.maxStablePerDay);
            stableSoldInWindow = wouldBe;
        }

        quoted = quote(hbarToStable, amountIn);
        uint256 floor = (quoted * (10_000 - l.maxSlippageBps)) / 10_000;
        if (minOut < floor) revert SlippageTooLoose(minOut, floor);

        lastTradeAt = uint64(block.timestamp);
    }
}
