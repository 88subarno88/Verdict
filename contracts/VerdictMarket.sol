// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IGuardedVault} from "./interfaces/IGuardedVault.sol";
import {ForecasterRegistry} from "./ForecasterRegistry.sol";
import {PriceOracle} from "./PriceOracle.sol";

/// @title VerdictMarket
/// @notice A conditional forecasting market in front of each consequential
///         trade an AI agent wants to make with a GuardedVault.
///
///   1. propose: the agent (an operator) proposes a trade of up to maxAmountIn.
///      The question is fixed by the owner's policy, not by the agent:
///      "If executed, does the vault stay within maxDrawdown X% over horizon H?"
///   2. forecast: anyone stakes HBAR on a probability p of YES (stay within).
///   3. close: P = sum(w*p) / sum(w), w = min(stake, influenceCap) * calibration.
///      With quorum and P > threshold, the trade is approved with
///      size = maxAmountIn * (P - threshold) / (1 - threshold); else every stake
///      is refunded.
///   4. execute: the market (the vault's agent) runs the approved swap.
///   5. resolve: after H, the resolver reports the lowest oracle price in the
///      window (citing HCS sequence numbers). The contract computes the
///      drawdown of the post-trade portfolio and the outcome.
///   6. claim: quadratic proper scoring rule. score = 1 - (p - o)^2. A fraction
///      k of the pot is paid in proportion to stake*score, the rest by stake, so
///      payouts add up to the total staked and are never negative. The proposer's
///      subsidy is also paid in proportion to stake*score.
///
/// @dev Inside Hedera contracts HBAR is in tinybars, so `nativeUnit` = 1e8 there
///      (1e18 on a local chain). Probabilities and weights are basis points.
contract VerdictMarket is ReentrancyGuard {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant SCORE_ONE = BPS * BPS; // a score of 1
    uint256 internal constant MAX_FORECASTERS = 32;

    enum State {
        None,
        Open,
        Approved,
        Executed,
        Resolved,
        Refunded
    }

    struct Policy {
        uint16 thresholdBps; // owner's confidence threshold θ
        uint16 maxDrawdownBps; // owner's risk budget X
        uint16 kBps; // share of the pot paid by score (k <= 1)
        uint8 minForecasters; // quorum
        uint8 maxForecasters;
        uint8 fastLanePerDay; // fast-lane trades allowed per 24h, so a big trade can't be split up
        uint32 forecastWindow; // seconds forecasts are accepted
        uint32 horizon; // H, seconds the outcome is measured over
        uint32 execWindow; // seconds after close to execute, else refund
        uint32 maxPriceAge; // oracle staleness limit at execution
        uint256 minStake;
        uint256 minTotalStake; // quorum
        uint256 influenceCap; // stake counted towards P per forecaster (0 = no cap)
        uint256 fastLaneHbar; // trades up to this size skip the market
        uint256 fastLaneStable;
    }

    struct Market {
        address proposer;
        bool hbarToStable;
        State state;
        uint16 probBps; // P at close
        uint64 closesAt;
        uint64 executedAt;
        bytes32 actionHash; // hash of the full proposal published on HCS
        uint256 maxAmountIn;
        uint256 subsidy;
        uint256 totalStake;
        uint256 weightedP; // sum(w * p)
        uint256 weightSum; // sum(w)
        uint256 amountIn; // approved size
        uint256 amountOut;
    }

    struct Outcome {
        uint256 hbarAfter; // vault balances right after execution
        uint256 stableAfter;
        uint256 startPrice; // oracle price at execution
        uint256 minPrice; // lowest oracle price in the horizon
        uint16 drawdownBps;
        bool withinBudget; // o = 1
        bool subsidyClaimed;
        uint64 hcsSeqFrom;
        uint64 hcsSeqTo;
        uint256 scoreSum; // A = sum(stake * score), score scaled by SCORE_ONE
        uint256 scorePool; // k * A: part of the pot paid by score
    }

    struct Forecast {
        address forecaster;
        uint16 pBps;
        uint16 weightBps; // calibration weight at forecast time
        bool claimed;
        uint256 stake;
    }

    address public owner;
    address public resolver;
    mapping(address => bool) public isOperator;

    IGuardedVault public immutable vault;
    PriceOracle public immutable oracle;
    ForecasterRegistry public immutable registry;
    uint256 public immutable nativeUnit;

    Policy internal policy; // read with currentPolicy(); a public getter is too wide for the stack
    uint256 public marketCount;
    uint64 public fastWindowStart;
    uint8 public fastTradesInWindow;

    mapping(uint256 => Market) internal _markets;
    mapping(uint256 => Outcome) internal _outcomes;
    mapping(uint256 => Policy) internal _policies; // snapshot at propose
    mapping(uint256 => Forecast[]) internal _forecasts;
    mapping(uint256 => mapping(address => uint256)) internal _forecastIndex; // index + 1

    event OperatorSet(address indexed operator, bool allowed);
    event ResolverSet(address indexed resolver);
    event PolicySet(Policy policy);
    event Proposed(
        uint256 indexed id,
        address indexed proposer,
        bool hbarToStable,
        uint256 maxAmountIn,
        bytes32 actionHash,
        uint256 subsidy,
        uint64 closesAt
    );
    event Forecasted(uint256 indexed id, address indexed forecaster, uint16 pBps, uint256 stake, uint16 weightBps);
    event Approved(uint256 indexed id, uint16 probBps, uint256 amountIn);
    event Refunded(uint256 indexed id, uint16 probBps, bool quorum, bool expired);
    event Executed(uint256 indexed id, uint256 amountIn, uint256 amountOut, uint256 startPrice);
    event Resolved(
        uint256 indexed id, bool withinBudget, uint16 drawdownBps, uint256 minPrice, uint64 hcsSeqFrom, uint64 hcsSeqTo
    );
    event Claimed(uint256 indexed id, address indexed to, uint256 amount);
    event SubsidyReturned(uint256 indexed id, address indexed to, uint256 amount);
    event FastLane(address indexed by, bool hbarToStable, uint256 amountIn, uint256 amountOut, bytes32 actionHash);

    error NotOwner();
    error NotOperator();
    error NotResolver();
    error BadPolicy();
    error BadState(State state);
    error TooEarly(uint256 at);
    error TooLate(uint256 at);
    error BadProbability();
    error StakeTooSmall(uint256 min);
    error AlreadyForecast();
    error ProposerCannotForecast();
    error MarketFull();
    error StalePrice(uint64 updatedAt);
    error BadMinPrice();
    error NothingToClaim();
    error TooLargeForFastLane(uint256 max);
    error FastLaneExhausted(uint8 perDay);
    error ZeroAmount();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (!isOperator[msg.sender]) revert NotOperator();
        _;
    }

    constructor(
        address vault_,
        address oracle_,
        address registry_,
        uint256 nativeUnit_,
        address operator_,
        address resolver_,
        Policy memory policy_
    ) {
        owner = msg.sender;
        vault = IGuardedVault(vault_);
        oracle = PriceOracle(oracle_);
        registry = ForecasterRegistry(registry_);
        nativeUnit = nativeUnit_;
        isOperator[operator_] = true;
        resolver = resolver_;
        _setPolicy(policy_);
        emit OperatorSet(operator_, true);
        emit ResolverSet(resolver_);
    }

    // ------------------------------------------------------------------ owner

    function setPolicy(Policy calldata policy_) external onlyOwner {
        _setPolicy(policy_);
    }

    function setOperator(address operator_, bool allowed) external onlyOwner {
        isOperator[operator_] = allowed;
        emit OperatorSet(operator_, allowed);
    }

    function setResolver(address resolver_) external onlyOwner {
        resolver = resolver_;
        emit ResolverSet(resolver_);
    }

    // ------------------------------------------------------------- lifecycle

    /// @notice Open a market on a trade. msg.value is the subsidy for forecasters.
    function propose(bool hbarToStable, uint256 maxAmountIn, bytes32 actionHash)
        external
        payable
        onlyOperator
        returns (uint256 id)
    {
        if (maxAmountIn == 0) revert ZeroAmount();
        id = ++marketCount;
        Policy memory pol = policy;
        _policies[id] = pol;
        Market storage m = _markets[id];
        m.proposer = msg.sender;
        m.hbarToStable = hbarToStable;
        m.state = State.Open;
        m.closesAt = uint64(block.timestamp + pol.forecastWindow);
        m.actionHash = actionHash;
        m.maxAmountIn = maxAmountIn;
        m.subsidy = msg.value;
        emit Proposed(id, msg.sender, hbarToStable, maxAmountIn, actionHash, msg.value, m.closesAt);
    }

    /// @notice Stake msg.value on the probability pBps that the vault stays within budget.
    function forecast(uint256 id, uint16 pBps) external payable {
        Market storage m = _markets[id];
        Policy storage pol = _policies[id];
        if (m.state != State.Open) revert BadState(m.state);
        if (block.timestamp >= m.closesAt) revert TooLate(m.closesAt);
        if (pBps > BPS) revert BadProbability();
        if (msg.sender == m.proposer) revert ProposerCannotForecast();
        if (msg.value < pol.minStake || msg.value == 0) revert StakeTooSmall(pol.minStake);
        if (_forecastIndex[id][msg.sender] != 0) revert AlreadyForecast();
        if (_forecasts[id].length >= pol.maxForecasters) revert MarketFull();

        uint16 c = registry.weightOf(msg.sender);
        uint256 counted = pol.influenceCap == 0 ? msg.value : Math.min(msg.value, pol.influenceCap);
        uint256 w = counted * c;
        m.weightedP += w * pBps;
        m.weightSum += w;
        m.totalStake += msg.value;

        _forecasts[id].push(Forecast({forecaster: msg.sender, pBps: pBps, weightBps: c, claimed: false, stake: msg.value}));
        _forecastIndex[id][msg.sender] = _forecasts[id].length;
        emit Forecasted(id, msg.sender, pBps, msg.value, c);
    }

    /// @notice After the forecast window: approve (with a size) or refund. Anyone can call.
    function close(uint256 id) external {
        Market storage m = _markets[id];
        Policy storage pol = _policies[id];
        if (m.state != State.Open) revert BadState(m.state);
        if (block.timestamp < m.closesAt) revert TooEarly(m.closesAt);

        uint16 p = uint16(probability(id));
        m.probBps = p;
        bool quorum = _forecasts[id].length >= pol.minForecasters && m.totalStake >= pol.minTotalStake;
        uint256 size = sizeFor(m.maxAmountIn, p, pol.thresholdBps);

        if (quorum && size > 0) {
            m.state = State.Approved;
            m.amountIn = size;
            emit Approved(id, p, size);
        } else {
            m.state = State.Refunded;
            emit Refunded(id, p, quorum, false);
        }
    }

    /// @notice Run the approved trade through the vault. minOut is in the output token.
    function execute(uint256 id, uint256 minOut) external onlyOperator nonReentrant {
        Market storage m = _markets[id];
        Policy storage pol = _policies[id];
        if (m.state != State.Approved) revert BadState(m.state);
        uint256 deadline = uint256(m.closesAt) + pol.execWindow;
        if (block.timestamp > deadline) revert TooLate(deadline);

        (uint256 price, uint64 at) = oracle.latest();
        if (price == 0 || block.timestamp > uint256(at) + pol.maxPriceAge) revert StalePrice(at);

        string memory reason = string.concat("verdict:", Strings.toString(id));
        uint256 out = m.hbarToStable
            ? vault.sellHbar(m.amountIn, minOut, reason)
            : vault.buyHbar(m.amountIn, minOut, reason);

        (uint256 h, uint256 u) = vault.balances();
        Outcome storage o = _outcomes[id];
        o.hbarAfter = h;
        o.stableAfter = u;
        o.startPrice = price;
        m.amountOut = out;
        m.executedAt = uint64(block.timestamp);
        m.state = State.Executed;
        emit Executed(id, m.amountIn, out, price);
    }

    /// @notice An approved trade that was not executed in time is refunded. Anyone can call.
    function expire(uint256 id) external {
        Market storage m = _markets[id];
        if (m.state != State.Approved) revert BadState(m.state);
        uint256 deadline = uint256(m.closesAt) + _policies[id].execWindow;
        if (block.timestamp <= deadline) revert TooEarly(deadline);
        m.state = State.Refunded;
        emit Refunded(id, m.probBps, true, true);
    }

    /// @notice Settle after the horizon with the lowest oracle price seen in it.
    /// @param minPrice lowest price in [executedAt, executedAt + horizon], same units as the oracle
    /// @param hcsSeqFrom first HCS sequence number of the price samples used
    /// @param hcsSeqTo last HCS sequence number of the price samples used
    function resolve(uint256 id, uint256 minPrice, uint64 hcsSeqFrom, uint64 hcsSeqTo) external {
        if (msg.sender != resolver) revert NotResolver();
        Market storage m = _markets[id];
        Policy storage pol = _policies[id];
        Outcome storage o = _outcomes[id];
        if (m.state != State.Executed) revert BadState(m.state);
        uint256 readyAt = uint256(m.executedAt) + pol.horizon;
        if (block.timestamp < readyAt) revert TooEarly(readyAt);
        // the window starts at the execution price, so its minimum cannot be higher
        if (minPrice == 0 || minPrice > o.startPrice) revert BadMinPrice();

        uint16 dd = drawdownBps(o.hbarAfter, o.stableAfter, o.startPrice, minPrice);
        bool within = dd <= pol.maxDrawdownBps;
        o.minPrice = minPrice;
        o.drawdownBps = dd;
        o.withinBudget = within;
        o.hcsSeqFrom = hcsSeqFrom;
        o.hcsSeqTo = hcsSeqTo;

        uint256 scoreSum;
        Forecast[] storage fs = _forecasts[id];
        for (uint256 i = 0; i < fs.length; i++) {
            scoreSum += fs[i].stake * score(fs[i].pBps, within);
            registry.record(fs[i].forecaster, fs[i].pBps, within);
        }
        o.scoreSum = scoreSum;
        o.scorePool = Math.mulDiv(scoreSum, pol.kBps, BPS * SCORE_ONE);
        m.state = State.Resolved;
        emit Resolved(id, within, dd, minPrice, hcsSeqFrom, hcsSeqTo);
    }

    /// @notice Forecasters collect their refund (blocked trade) or payout (resolved).
    function claim(uint256 id) external nonReentrant {
        uint256 idx = _forecastIndex[id][msg.sender];
        if (idx == 0) revert NothingToClaim();
        Forecast storage f = _forecasts[id][idx - 1];
        State s = _markets[id].state;
        if (f.claimed || (s != State.Resolved && s != State.Refunded)) revert NothingToClaim();
        uint256 amount = payoutOf(id, msg.sender);
        f.claimed = true;
        _send(msg.sender, amount);
        emit Claimed(id, msg.sender, amount);
    }

    /// @notice The proposer gets the subsidy back if the trade was blocked, or if
    ///         nobody earned any score.
    function reclaimSubsidy(uint256 id) external nonReentrant {
        Market storage m = _markets[id];
        Outcome storage o = _outcomes[id];
        bool refundable = m.state == State.Refunded || (m.state == State.Resolved && o.scoreSum == 0);
        if (msg.sender != m.proposer || !refundable || o.subsidyClaimed || m.subsidy == 0) revert NothingToClaim();
        o.subsidyClaimed = true;
        _send(m.proposer, m.subsidy);
        emit SubsidyReturned(id, m.proposer, m.subsidy);
    }

    /// @notice Small trades skip the market (the "fast lane"); the vault's own limits still apply.
    function fastTrade(bool hbarToStable, uint256 amountIn, uint256 minOut, bytes32 actionHash)
        external
        onlyOperator
        nonReentrant
        returns (uint256 out)
    {
        uint256 max = hbarToStable ? policy.fastLaneHbar : policy.fastLaneStable;
        if (amountIn > max) revert TooLargeForFastLane(max);
        if (block.timestamp >= uint256(fastWindowStart) + 1 days) {
            fastWindowStart = uint64(block.timestamp);
            fastTradesInWindow = 0;
        }
        if (fastTradesInWindow >= policy.fastLanePerDay) revert FastLaneExhausted(policy.fastLanePerDay);
        fastTradesInWindow += 1;
        out = hbarToStable
            ? vault.sellHbar(amountIn, minOut, "verdict:fast-lane")
            : vault.buyHbar(amountIn, minOut, "verdict:fast-lane");
        emit FastLane(msg.sender, hbarToStable, amountIn, out, actionHash);
    }

    // ------------------------------------------------------------------ views

    /// @notice Current aggregate P in bps (0 with no forecasts).
    function probability(uint256 id) public view returns (uint256) {
        Market storage m = _markets[id];
        return m.weightSum == 0 ? 0 : m.weightedP / m.weightSum;
    }

    /// @notice size = max * (P - θ) / (1 - θ), or 0 if P <= θ.
    function sizeFor(uint256 maxAmountIn, uint256 pBps, uint256 thresholdBps) public pure returns (uint256) {
        if (pBps <= thresholdBps) return 0;
        return (maxAmountIn * (pBps - thresholdBps)) / (BPS - thresholdBps);
    }

    /// @notice Quadratic score 1 - (p - o)^2, scaled by SCORE_ONE.
    function score(uint256 pBps, bool outcome) public pure returns (uint256) {
        uint256 o = outcome ? BPS : 0;
        uint256 d = pBps > o ? pBps - o : o - pBps;
        return SCORE_ONE - d * d;
    }

    /// @notice Loss of the post-trade portfolio from startPrice to minPrice, in bps.
    function drawdownBps(uint256 hbar, uint256 stable_, uint256 startPrice, uint256 minPrice)
        public
        view
        returns (uint16)
    {
        uint256 v0 = stable_ + Math.mulDiv(hbar, startPrice, nativeUnit);
        if (v0 == 0 || minPrice >= startPrice) return 0;
        uint256 loss = Math.mulDiv(hbar, startPrice - minPrice, nativeUnit);
        return uint16(Math.mulDiv(loss, BPS, v0));
    }

    /// @notice What `forecaster` can claim from market `id` (0 if nothing, or already claimed).
    function payoutOf(uint256 id, address forecaster) public view returns (uint256) {
        uint256 idx = _forecastIndex[id][forecaster];
        if (idx == 0) return 0;
        Forecast storage f = _forecasts[id][idx - 1];
        if (f.claimed) return 0;
        Market storage m = _markets[id];
        if (m.state == State.Refunded) return f.stake;
        if (m.state != State.Resolved) return 0;

        Outcome storage o = _outcomes[id];
        // the stake-proportional part: (1 - k) of the pot, in effect
        uint256 amount = Math.mulDiv(m.totalStake - o.scorePool, f.stake, m.totalStake);
        if (o.scoreSum > 0) {
            uint256 sw = f.stake * score(f.pBps, o.withinBudget); // stake * score
            amount += Math.mulDiv(o.scorePool + m.subsidy, sw, o.scoreSum);
        }
        return amount;
    }

    function currentPolicy() external view returns (Policy memory) {
        return policy;
    }

    function getMarket(uint256 id) external view returns (Market memory) {
        return _markets[id];
    }

    function getOutcome(uint256 id) external view returns (Outcome memory) {
        return _outcomes[id];
    }

    function getPolicy(uint256 id) external view returns (Policy memory) {
        return _policies[id];
    }

    function getForecasts(uint256 id) external view returns (Forecast[] memory) {
        return _forecasts[id];
    }

    // --------------------------------------------------------------- internal

    function _setPolicy(Policy memory p) internal {
        if (
            p.thresholdBps >= BPS || p.maxDrawdownBps > BPS || p.kBps > BPS || p.minForecasters == 0
                || p.maxForecasters < p.minForecasters || p.maxForecasters > MAX_FORECASTERS
        ) revert BadPolicy();
        policy = p;
        emit PolicySet(p);
    }

    function _send(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
