// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ForecasterRegistry
/// @notice Track record of every forecaster, turned into a calibration weight c.
///
///         Each resolved forecast p (in [0,1]) with outcome o in {0,1} has a Brier
///         score b = (p - o)^2 and a skill 1 - 4b:
///           p = o (perfect)          -> skill  1
///           p = 0.5 (no information) -> skill  0
///           p = 1 - o (confidently wrong) -> skill -3
///         The weight is the mean skill, shrunk towards a low prior so a new
///         wallet starts with little influence (the defence against a whale):
///           c = (n0 * s0 + sum(skill)) / (n0 + n), clamped to [cMin, 1].
///
/// @dev All probabilities and weights are in basis points (1e4 = 1).
contract ForecasterRegistry {
    uint256 internal constant BPS = 10_000;

    struct Record {
        uint32 count; // resolved forecasts
        int256 skillSum; // sum of (1e4 - 4 * brier), brier in bps
        uint256 brierSum; // sum of brier scores, bps (for display)
    }

    struct Prior {
        uint32 n0; // pseudo-count of prior observations
        uint16 s0Bps; // prior skill
        uint16 cMinBps; // floor, so every forecast still counts a little
    }

    address public owner;
    Prior public prior;
    mapping(address => bool) public isMarket;
    mapping(address => Record) public records;

    event MarketSet(address indexed market, bool allowed);
    event PriorSet(Prior prior);
    event Recorded(address indexed forecaster, uint16 pBps, bool outcome, uint256 brierBps, uint16 newWeightBps);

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

    function setPrior(Prior calldata prior_) external {
        if (msg.sender != owner) revert NotOwner();
        _setPrior(prior_);
    }

    /// @notice Called by a market when it resolves, once per forecast.
    function record(address forecaster, uint16 pBps, bool outcome) external {
        if (!isMarket[msg.sender]) revert NotMarket();
        uint256 o = outcome ? BPS : 0;
        uint256 d = pBps > o ? pBps - o : o - pBps;
        uint256 brier = (d * d) / BPS; // bps
        Record storage r = records[forecaster];
        r.count += 1;
        r.skillSum += int256(BPS) - 4 * int256(brier);
        r.brierSum += brier;
        emit Recorded(forecaster, pBps, outcome, brier, weightOf(forecaster));
    }

    /// @notice Calibration weight c in bps.
    function weightOf(address forecaster) public view returns (uint16) {
        Record memory r = records[forecaster];
        Prior memory p = prior;
        int256 num = int256(uint256(p.n0)) * int256(uint256(p.s0Bps)) + r.skillSum;
        int256 den = int256(uint256(p.n0) + r.count);
        int256 c = den == 0 ? int256(uint256(p.s0Bps)) : num / den;
        if (c < int256(uint256(p.cMinBps))) return p.cMinBps;
        if (c > int256(BPS)) return uint16(BPS);
        return uint16(uint256(c));
    }

    /// @notice Mean Brier score in bps (lower is better); 0 if no history.
    function meanBrier(address forecaster) external view returns (uint256) {
        Record memory r = records[forecaster];
        return r.count == 0 ? 0 : r.brierSum / r.count;
    }

    function _setPrior(Prior memory p) internal {
        if (p.s0Bps > BPS || p.cMinBps == 0 || p.cMinBps > BPS) revert BadPrior();
        prior = p;
        emit PriorSet(p);
    }
}
