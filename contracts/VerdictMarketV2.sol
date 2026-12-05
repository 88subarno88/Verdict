// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IGuardedVault} from "./interfaces/IGuardedVault.sol";
import {ForecasterRegistryV2} from "./ForecasterRegistryV2.sol";
import {PriceOracle} from "./PriceOracle.sol";

/// @title VerdictMarketV2
/// @notice A forecasting market in front of each consequential trade an AI agent
///         wants to make with a GuardedVault, which settles BOTH branches.
///
///   The question is fixed by the owner's policy, not by the agent:
///     "If the FULL proposed trade ran at close, would the vault lose more than
///      X% of its value within H?"
///   Its outcome depends only on the HBAR price path and on a portfolio that is
///   known at close (the vault's holdings after the full trade, valued at the
///   oracle price). So the market resolves whether or not the trade ran: a
///   blocked trade is scored exactly like an executed one. Classic futarchy can
///   only score the branch it took; here forecasters are paid for correctly
///   blocking, and calibration is learned from every decision, not only from the
///   trades that went through.
///
///   1. propose: the agent (an operator) proposes a trade of up to maxAmountIn.
///   2. forecast: anyone stakes HBAR on p = P(stay within budget). No slot limit.
///   3. close (anyone): P = sum(w*p)/sum(w), w = min(stake, influenceCap) * c,
///      c from the registry. Newcomers together hold at most `newcomerShareBps`
///      of the weight (the Sybil defence). The oracle price and the vault's
///      holdings are snapshotted, with and without the full trade.
///        - no quorum            -> Refunded (nothing is scored)
///        - a sell (it only lowers HBAR exposure, so it can only lower the
///          drawdown) with `derisk` on -> approved at full size
///        - a buy: approved if P > threshold, sized
///          max * min(1, (P - threshold) / (fullSize - threshold))
///   4. execute: the operator runs the approved size through the vault within
///      execWindow. Not executing changes nothing about the scoring.
///   5. resolve: after closesAt + H, the resolver reports the lowest oracle price
///      in [closesAt, closesAt + H] (citing HCS sequence numbers).
///   6. claim: Lambert et al.'s weighted-score wagering mechanism with the
///      quadratic score s = 1 - (p - o)^2:
///         payout_i = stake_i * (1 + k * (s_i - avg_s))
///      (strictly proper, budget-balanced, never negative), plus a share of the
///      proposer's subsidy at a fixed rate: subsidy * counted_i * s_i / sum(counted).
///      The unpaid part of the subsidy goes back to the proposer.
///   Liveness: if a market is not closed or not resolved in time (resolveGrace),
///   anyone can refund every stake, so funds can't be locked by a dead resolver.
///
/// @dev HBAR is in tinybars inside Hedera contracts: `nativeUnit` = 1e8 there
///      (1e18 on a local chain). Probabilities and weights are basis points. The
///      oracle price is in stable units (6 dp) per whole HBAR.
contract VerdictMarketV2 is ReentrancyGuard {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant SCORE_ONE = BPS * BPS; // a score of 1

    enum State {
        None,
        Open,
        Closed, // decided (approved or blocked), waiting for the outcome
        Resolved,
        Refunded
    }

    struct Policy {
        uint16 thresholdBps; // owner's confidence bar θ
        uint16 fullSizeBps; // P at which the full size runs
        uint16 maxDrawdownBps; // owner's risk budget X
        uint16 kBps; // how much of each stake is redistributed by score
        uint16 newcomerShareBps; // max share of the weight held by newcomers (1e4 = no cap)
        uint8 minForecasters; // quorum
        uint8 fastLanePerDay; // fast-lane trades per 24h, so a big trade can't be split up
        bool derisk; // sells pass when there is quorum
        uint32 forecastWindow; // seconds forecasts are accepted
        uint32 horizon; // H, seconds the outcome is measured over, from close
        uint32 execWindow; // seconds after close to execute
        uint32 maxPriceAge; // oracle staleness limit at close
        uint32 resolveGrace; // after this, anyone can refund an unfinished market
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
        bool approved;
        bool executed;
        uint16 probBps; // P at close
        uint64 closesAt;
        uint64 executedAt;
        bytes32 actionHash; // hash of the full proposal published on HCS
        uint256 maxAmountIn;
        uint256 subsidy;
        uint256 totalStake;
        uint256 amountIn; // approved size
        uint256 amountOut;
    }

    struct Outcome {
        uint256 startPrice; // oracle price at close
        uint256 hbarBefore; // vault at close: the "hold" branch
        uint256 stableBefore;
        uint256 hbarIfFull; // vault after the full proposal at the oracle price: the question
        uint256 stableIfFull;
        uint256 minPrice; // lowest oracle price in [closesAt, closesAt + H]
        uint16 drawdownBps; // of the full proposal
        uint16 holdDrawdownBps; // had nothing been traded
        bool withinBudget; // o = 1
        bool subsidyClaimed;
        uint64 hcsSeqFrom;
        uint64 hcsSeqTo;
        uint256 scoreSum; // A = sum(stake * score), score scaled by SCORE_ONE
        uint256 countedScoreSum; // sum(counted * score)
    }

    struct Forecast {
        address forecaster;
        uint16 pBps;
        uint16 weightBps; // calibration weight at forecast time
        bool newcomer;
        bool claimed;
        bool recorded; // written to the registry
        uint256 stake;
        uint256 counted; // stake counted towards P (influence cap applied)
    }

    /// Running sums, so close/resolve are O(1) however many forecasts there are.
    struct Sums {
        uint256 s1; // sum(stake)
        uint256 sp; // sum(stake * p)
        uint256 spp; // sum(stake * p^2)
        uint256 c1; // sum(counted)
        uint256 cp;
        uint256 cpp;
        uint256 wV; // veterans: sum(w), sum(w * p)
        uint256 wpV;
        uint256 wN; // newcomers
        uint256 wpN;
    }

    address public owner;
    address public resolver;
    mapping(address => bool) public isOperator;

    IGuardedVault public immutable vault;
    PriceOracle public immutable oracle;
    ForecasterRegistryV2 public immutable registry;
    uint256 public immutable nativeUnit;

    Policy internal policy; // read with currentPolicy()
    uint256 public marketCount;
    uint64 public fastWindowStart;
    uint8 public fastTradesInWindow;

    mapping(uint256 => Market) internal _markets;
    mapping(uint256 => Outcome) internal _outcomes;
    mapping(uint256 => Policy) internal _policies; // snapshot at propose
    mapping(uint256 => Sums) internal _sums;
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
    event Forecasted(uint256 indexed id, address indexed forecaster, uint16 pBps, uint256 stake, uint16 weightBps, bool newcomer);
    event Closed(uint256 indexed id, uint16 probBps, bool approved, uint256 amountIn, uint256 startPrice);
    event Refunded(uint256 indexed id, uint16 probBps, bool abandoned);
    event Executed(uint256 indexed id, uint256 amountIn, uint256 amountOut);
    event Resolved(
        uint256 indexed id,
        bool withinBudget,
        uint16 drawdownBps,
        uint16 holdDrawdownBps,
        uint256 minPrice,
        uint64 hcsSeqFrom,
        uint64 hcsSeqTo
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
    error NotApproved();
    error AlreadyExecuted();
    error StalePrice(uint64 updatedAt);
    error BadMinPrice();
    error BadSeqRange();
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
        registry = ForecasterRegistryV2(registry_);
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

        uint16 c = registry.weightOf(msg.sender);
        bool newcomer = registry.isNewcomer(msg.sender);
        uint256 counted = pol.influenceCap == 0 ? msg.value : Math.min(msg.value, pol.influenceCap);
        uint256 w = counted * c;
        uint256 p = pBps;

        Sums storage s = _sums[id];
        s.s1 += msg.value;
        s.sp += msg.value * p;
        s.spp += msg.value * p * p;
        s.c1 += counted;
        s.cp += counted * p;
        s.cpp += counted * p * p;
        if (newcomer) {
            s.wN += w;
            s.wpN += w * p;
        } else {
            s.wV += w;
            s.wpV += w * p;
        }
        m.totalStake += msg.value;

        _forecasts[id].push(
            Forecast({
                forecaster: msg.sender,
                pBps: pBps,
                weightBps: c,
                newcomer: newcomer,
                claimed: false,
                recorded: false,
                stake: msg.value,
                counted: counted
            })
        );
        _forecastIndex[id][msg.sender] = _forecasts[id].length;
        emit Forecasted(id, msg.sender, pBps, msg.value, c, newcomer);
    }

    /// @notice After the forecast window: decide, and snapshot what the question is about. Anyone can call.
    function close(uint256 id) external {
        Market storage m = _markets[id];
        Policy storage pol = _policies[id];
        if (m.state != State.Open) revert BadState(m.state);
        if (block.timestamp < m.closesAt) revert TooEarly(m.closesAt);

        (uint256 p, uint256 wEff) = _aggregate(_sums[id], pol.newcomerShareBps);
        m.probBps = uint16(p);
        bool quorum = _forecasts[id].length >= pol.minForecasters && m.totalStake >= pol.minTotalStake && wEff > 0;
        if (!quorum) {
            m.state = State.Refunded;
            emit Refunded(id, uint16(p), false);
            return;
        }

        (uint256 price, uint64 at) = oracle.latest();
        if (price == 0 || block.timestamp > uint256(at) + pol.maxPriceAge) revert StalePrice(at);
        (uint256 h, uint256 u) = vault.balances();
        Outcome storage o = _outcomes[id];
        o.startPrice = price;
        o.hbarBefore = h;
        o.stableBefore = u;
        if (m.hbarToStable) {
            uint256 x = Math.min(m.maxAmountIn, h);
            o.hbarIfFull = h - x;
            o.stableIfFull = u + Math.mulDiv(x, price, nativeUnit);
        } else {
            uint256 x = Math.min(m.maxAmountIn, u);
            o.hbarIfFull = h + Math.mulDiv(x, nativeUnit, price);
            o.stableIfFull = u - x;
        }

        uint256 size = (m.hbarToStable && pol.derisk)
            ? m.maxAmountIn
            : sizeFor(m.maxAmountIn, p, pol.thresholdBps, pol.fullSizeBps);
        m.approved = size > 0;
        m.amountIn = size;
        m.state = State.Closed;
        emit Closed(id, uint16(p), m.approved, size, price);
    }

    /// @notice Run the approved trade through the vault, within execWindow of close.
    function execute(uint256 id, uint256 minOut) external onlyOperator nonReentrant {
        Market storage m = _markets[id];
        if (m.state != State.Closed) revert BadState(m.state);
        if (!m.approved) revert NotApproved();
        if (m.executed) revert AlreadyExecuted();
        uint256 deadline = uint256(m.closesAt) + _policies[id].execWindow;
        if (block.timestamp > deadline) revert TooLate(deadline);

        string memory reason = string.concat("verdict2:", Strings.toString(id));
        uint256 out = m.hbarToStable
            ? vault.sellHbar(m.amountIn, minOut, reason)
            : vault.buyHbar(m.amountIn, minOut, reason);
        m.executed = true;
        m.amountOut = out;
        m.executedAt = uint64(block.timestamp);
        emit Executed(id, m.amountIn, out);
    }

    /// @notice Settle after the horizon with the lowest oracle price in [closesAt, closesAt + H].
    ///         Approved and blocked markets resolve the same way.
    function resolve(uint256 id, uint256 minPrice, uint64 hcsSeqFrom, uint64 hcsSeqTo) external {
        if (msg.sender != resolver) revert NotResolver();
        Market storage m = _markets[id];
        Policy storage pol = _policies[id];
        Outcome storage o = _outcomes[id];
        if (m.state != State.Closed) revert BadState(m.state);
        uint256 readyAt = uint256(m.closesAt) + pol.horizon;
        if (block.timestamp < readyAt) revert TooEarly(readyAt);
        // the window starts at the close price, so its minimum cannot be higher
        if (minPrice == 0 || minPrice > o.startPrice) revert BadMinPrice();
        if (hcsSeqFrom > hcsSeqTo) revert BadSeqRange();

        uint16 dd = drawdownBps(o.hbarIfFull, o.stableIfFull, o.startPrice, minPrice);
        bool within = dd <= pol.maxDrawdownBps;
        o.minPrice = minPrice;
        o.drawdownBps = dd;
        o.holdDrawdownBps = drawdownBps(o.hbarBefore, o.stableBefore, o.startPrice, minPrice);
        o.withinBudget = within;
        o.hcsSeqFrom = hcsSeqFrom;
        o.hcsSeqTo = hcsSeqTo;

        Sums storage s = _sums[id];
        o.scoreSum = _scoreSum(s.s1, s.sp, s.spp, within);
        o.countedScoreSum = _scoreSum(s.c1, s.cp, s.cpp, within);
        m.state = State.Resolved;
        emit Resolved(id, within, dd, o.holdDrawdownBps, minPrice, hcsSeqFrom, hcsSeqTo);
    }

    /// @notice Liveness: refund every stake if a market was never closed, or never
    ///         resolved, within resolveGrace. Anyone can call.
    function abandon(uint256 id) external {
        Market storage m = _markets[id];
        Policy storage pol = _policies[id];
        uint256 at;
        if (m.state == State.Open) at = uint256(m.closesAt) + pol.resolveGrace;
        else if (m.state == State.Closed) at = uint256(m.closesAt) + pol.horizon + pol.resolveGrace;
        else revert BadState(m.state);
        if (block.timestamp < at) revert TooEarly(at);
        m.state = State.Refunded;
        emit Refunded(id, m.probBps, true);
    }

    /// @notice Write resolved forecasts [from, to) to the registry. Anyone can call,
    ///         so a losing forecaster can't keep its weight by never claiming.
    function recordForecasts(uint256 id, uint256 from, uint256 to) external {
        Market storage m = _markets[id];
        if (m.state != State.Resolved) revert BadState(m.state);
        Forecast[] storage fs = _forecasts[id];
        if (to > fs.length) to = fs.length;
        bool within = _outcomes[id].withinBudget;
        for (uint256 i = from; i < to; i++) {
            Forecast storage f = fs[i];
            if (f.recorded) continue;
            f.recorded = true;
            registry.record(f.forecaster, f.pBps, m.probBps, within, f.counted);
        }
    }

    /// @notice Forecasters collect their payout (resolved) or refund.
    function claim(uint256 id) external nonReentrant {
        uint256 idx = _forecastIndex[id][msg.sender];
        if (idx == 0) revert NothingToClaim();
        Forecast storage f = _forecasts[id][idx - 1];
        Market storage m = _markets[id];
        if (f.claimed || (m.state != State.Resolved && m.state != State.Refunded)) revert NothingToClaim();
        uint256 amount = payoutOf(id, msg.sender);
        f.claimed = true;
        if (m.state == State.Resolved && !f.recorded) {
            // a registry problem must never lock a payout
            try registry.record(f.forecaster, f.pBps, m.probBps, _outcomes[id].withinBudget, f.counted) {
                f.recorded = true;
            } catch {}
        }
        _send(msg.sender, amount);
        emit Claimed(id, msg.sender, amount);
    }

    /// @notice The proposer takes back the subsidy not paid out: all of it after a refund.
    function reclaimSubsidy(uint256 id) external nonReentrant {
        Market storage m = _markets[id];
        Outcome storage o = _outcomes[id];
        if (msg.sender != m.proposer || o.subsidyClaimed || m.subsidy == 0) revert NothingToClaim();
        uint256 amount;
        if (m.state == State.Refunded) amount = m.subsidy;
        else if (m.state == State.Resolved) amount = m.subsidy - subsidyPaid(id);
        else revert NothingToClaim();
        o.subsidyClaimed = true;
        _send(m.proposer, amount);
        emit SubsidyReturned(id, m.proposer, amount);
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
            ? vault.sellHbar(amountIn, minOut, "verdict2:fast-lane")
            : vault.buyHbar(amountIn, minOut, "verdict2:fast-lane");
        emit FastLane(msg.sender, hbarToStable, amountIn, out, actionHash);
    }

    // ------------------------------------------------------------------ views

    /// @notice Current aggregate P in bps, with the newcomer cap applied (0 with no weight).
    function probability(uint256 id) public view returns (uint256 p) {
        (p,) = _aggregate(_sums[id], _policies[id].newcomerShareBps);
    }

    /// @notice size = max * min(1, (P - θ) / (fullSize - θ)), or 0 if P <= θ.
    function sizeFor(uint256 maxAmountIn, uint256 pBps, uint256 thresholdBps, uint256 fullSizeBps)
        public
        pure
        returns (uint256)
    {
        if (pBps <= thresholdBps) return 0;
        if (pBps >= fullSizeBps) return maxAmountIn;
        return (maxAmountIn * (pBps - thresholdBps)) / (fullSizeBps - thresholdBps);
    }

    /// @notice Quadratic score 1 - (p - o)^2, scaled by SCORE_ONE.
    function score(uint256 pBps, bool outcome) public pure returns (uint256) {
        uint256 o = outcome ? BPS : 0;
        uint256 d = pBps > o ? pBps - o : o - pBps;
        return SCORE_ONE - d * d;
    }

    /// @notice Loss of a portfolio (hbar, stable) from startPrice to minPrice, in bps of its value.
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
        Sums storage s = _sums[id];
        uint256 k = _policies[id].kBps;
        uint256 sc = score(f.pBps, o.withinBudget);
        // stake * (1 + k * (score - A/T)), exactly; the sum over forecasters is T
        uint256 denom = BPS * SCORE_ONE * s.s1;
        uint256 num = denom + k * sc * s.s1 - k * o.scoreSum;
        uint256 amount = Math.mulDiv(f.stake, num, denom);
        if (m.subsidy > 0 && s.c1 > 0) amount += Math.mulDiv(m.subsidy, f.counted * sc, s.c1 * SCORE_ONE);
        return amount;
    }

    /// @notice Part of the subsidy paid to forecasters in a resolved market.
    function subsidyPaid(uint256 id) public view returns (uint256) {
        Sums storage s = _sums[id];
        if (_markets[id].state != State.Resolved || s.c1 == 0) return 0;
        return Math.mulDiv(_markets[id].subsidy, _outcomes[id].countedScoreSum, s.c1 * SCORE_ONE);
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

    function forecastCount(uint256 id) external view returns (uint256) {
        return _forecasts[id].length;
    }

    // --------------------------------------------------------------- internal

    /// P with the newcomers' total weight capped at shareBps of the whole.
    function _aggregate(Sums storage s, uint16 shareBps) internal view returns (uint256 p, uint256 wEff) {
        uint256 wN = s.wN;
        uint256 wpN = s.wpN;
        if (shareBps < BPS) {
            uint256 maxN = Math.mulDiv(s.wV, shareBps, BPS - shareBps);
            if (wN > maxN) {
                wpN = Math.mulDiv(wpN, maxN, wN);
                wN = maxN;
            }
        }
        wEff = s.wV + wN;
        p = wEff == 0 ? 0 : (s.wpV + wpN) / wEff;
    }

    /// sum(x_i * score_i) from sum(x), sum(x*p), sum(x*p^2).
    function _scoreSum(uint256 x1, uint256 xp, uint256 xpp, bool within) internal pure returns (uint256) {
        // sum(x * (p - o)^2): o = 0 -> xpp; o = 1 -> x1*BPS^2 - 2*BPS*xp + xpp
        uint256 sq = within ? x1 * SCORE_ONE + xpp - 2 * BPS * xp : xpp;
        return x1 * SCORE_ONE - sq;
    }

    function _setPolicy(Policy memory p) internal {
        if (
            p.thresholdBps >= BPS || p.fullSizeBps <= p.thresholdBps || p.fullSizeBps > BPS || p.maxDrawdownBps > BPS
                || p.kBps > BPS || p.newcomerShareBps > BPS || p.minForecasters == 0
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
