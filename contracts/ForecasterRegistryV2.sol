// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ForecasterRegistryV2
/// @notice Track record of every forecaster, turned into a calibration weight c.
///
///   v1 scored each forecast against "no information" (skill = 1 - 4*Brier) and
///   counted every forecast the same. Two problems (found in review):
///     - most trades stay within budget, so "always 99%" looked skilled;
///     - a 1-HBAR forecast counted as much as a 50-HBAR one, so a track record
///       could be farmed with dust.
///
///   v2 scores each forecast against the market's own consensus P at close:
///       rel = Brier(P) - Brier(p)          (bps, > 0 if p beat the consensus)
///   Copying the consensus earns exactly 0, so influence can't be farmed by
///   echoing others; Brier is proper, so reporting what you believe is the best
///   way to earn it. Evidence is weighted by the stake that counted towards P:
///       c = s0 + kappa * sum(stake * rel) / (priorStake + sum(stake)),
///   clamped to [cMin, 1]. A dust forecast barely moves c; the prior stake
///   (e.g. 50 HBAR) has to be outweighed by real money at risk.
///
///   Newcomers: an address is a veteran once `veteranStake` of its stake has been
///   resolved, or if the owner marked it `trusted` (bootstrap for known agents,
///   e.g. ones with an ERC-8004 identity). The market caps the total weight of
///   newcomers per market, which is the Sybil defence: ten fresh wallets share
///   one small slice of influence instead of taking over.
///
/// @dev Probabilities, weights and Brier scores are in basis points (1e4 = 1).
contract ForecasterRegistryV2 {
    uint256 internal constant BPS = 10_000;

    struct Record {
        uint32 count; // resolved forecasts
        uint256 stakeSum; // sum of counted stake (native units)
        int256 relSum; // sum of stake * rel, rel in bps
        uint256 brierSum; // sum of Brier scores in bps, unweighted (for display)
    }

    struct Prior {
        uint16 s0Bps; // starting weight
        uint16 cMinBps; // floor, so every forecast still counts a little
        uint16 kappa; // how strongly beating the consensus moves c
        uint256 priorStake; // pseudo-stake of the prior (native units)
        uint256 veteranStake; // resolved stake needed to stop being a newcomer
    }

    address public owner;
    Prior public prior;
    mapping(address => bool) public isMarket;
    mapping(address => bool) public trusted;
    mapping(address => Record) public records;

    event MarketSet(address indexed market, bool allowed);
    event TrustedSet(address indexed forecaster, bool trusted);
    event PriorSet(Prior prior);
    event Recorded(address indexed forecaster, uint16 pBps, uint16 consensusBps, bool outcome, int256 relBps, uint16 newWeightBps);

    error NotOwner();
    error NotMarket();
    error BadPrior();

    constructor(Prior memory prior_) {
        owner = msg.sender;
        _setPrior(prior_);
    }

    function setMarket(address market, bool allowed) external {
        if (msg.sender != owner) revert NotOwner();
        isMarket[market] = allowed;
        emit MarketSet(market, allowed);
    }

    function setTrusted(address forecaster, bool trusted_) external {
        if (msg.sender != owner) revert NotOwner();
        trusted[forecaster] = trusted_;
        emit TrustedSet(forecaster, trusted_);
    }

    function setPrior(Prior calldata prior_) external {
        if (msg.sender != owner) revert NotOwner();
        _setPrior(prior_);
    }

    /// @notice Brier score (p - o)^2 in bps.
    function brier(uint256 pBps, bool outcome) public pure returns (uint256) {
        uint256 o = outcome ? BPS : 0;
        uint256 d = pBps > o ? pBps - o : o - pBps;
        return (d * d) / BPS;
    }

    /// @notice Called by a market once per resolved forecast.
    /// @param stake the stake that counted towards the market's P (after the influence cap)
    function record(address forecaster, uint16 pBps, uint16 consensusBps, bool outcome, uint256 stake) external {
        if (!isMarket[msg.sender]) revert NotMarket();
        uint256 b = brier(pBps, outcome);
        int256 rel = int256(brier(consensusBps, outcome)) - int256(b);
        Record storage r = records[forecaster];
        r.count += 1;
        r.stakeSum += stake;
        r.relSum += int256(stake) * rel;
        r.brierSum += b;
        emit Recorded(forecaster, pBps, consensusBps, outcome, rel, weightOf(forecaster));
    }

    /// @notice Calibration weight c in bps.
    function weightOf(address forecaster) public view returns (uint16) {
        Record memory r = records[forecaster];
        Prior memory p = prior;
        int256 den = int256(p.priorStake + r.stakeSum);
        int256 c = int256(uint256(p.s0Bps));
        if (den > 0) c += (int256(uint256(p.kappa)) * r.relSum) / den;
        if (c < int256(uint256(p.cMinBps))) return p.cMinBps;
        if (c > int256(BPS)) return uint16(BPS);
        return uint16(uint256(c));
    }

    /// @notice True until the forecaster has `veteranStake` of resolved stake (or is trusted).
    function isNewcomer(address forecaster) public view returns (bool) {
        return !trusted[forecaster] && records[forecaster].stakeSum < prior.veteranStake;
    }

    /// @notice Mean Brier score in bps (lower is better); 0 if no history.
    function meanBrier(address forecaster) external view returns (uint256) {
        Record memory r = records[forecaster];
        return r.count == 0 ? 0 : r.brierSum / r.count;
    }

    function _setPrior(Prior memory p) internal {
        if (p.s0Bps > BPS || p.cMinBps == 0 || p.cMinBps > BPS || p.s0Bps < p.cMinBps) revert BadPrior();
        prior = p;
        emit PriorSet(p);
    }
}
