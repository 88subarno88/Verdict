// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PriceOracle
/// @notice HBAR price pushed by a trusted reporter. Every sample the reporter
///         pushes is also published to an HCS topic, and `hcsSeq` links the two.
///         The reporter is a trusted party (disclosed in the README); a Pyth feed
///         can replace it behind the same `latest()` view.
/// @dev    `price` = stable-token units (USDC, 6 dp) per ONE whole HBAR, i.e.
///         0.25 USD/HBAR -> 250_000. The testnet pool price is off-market, which
///         is why risk is measured with this price and not the pool's.
contract PriceOracle {
    address public owner;
    address public reporter;

    uint256 public price;
    uint64 public updatedAt;
    uint64 public hcsSeq;

    event ReporterSet(address indexed reporter);
    event PricePushed(uint256 price, uint64 hcsSeq, uint64 at);

    error NotOwner();
    error NotReporter();
    error ZeroPrice();

    constructor(address reporter_) {
        owner = msg.sender;
        reporter = reporter_;
        emit ReporterSet(reporter_);
    }

    function setReporter(address reporter_) external {
        if (msg.sender != owner) revert NotOwner();
        reporter = reporter_;
        emit ReporterSet(reporter_);
    }

    function push(uint256 price_, uint64 hcsSeq_) external {
        if (msg.sender != reporter) revert NotReporter();
        if (price_ == 0) revert ZeroPrice();
        price = price_;
        hcsSeq = hcsSeq_;
        updatedAt = uint64(block.timestamp);
        emit PricePushed(price_, hcsSeq_, uint64(block.timestamp));
    }

    function latest() external view returns (uint256, uint64) {
        return (price, updatedAt);
    }
}
