// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// Local-test stand-ins only. Never deployed to Hedera.

contract MockStable is ERC20 {
    constructor() ERC20("Mock USDC", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Fixed-price router: 1 native unit -> `rate` stable units (scaled by 1e18),
/// with an optional "haircut" to simulate execution worse than the quote.
contract MockRouter {
    IERC20 public immutable stable;
    uint256 public rate; // stable per native, 1e18 fixed point
    uint256 public haircutBps;

    constructor(address stable_, uint256 rate_) payable {
        stable = IERC20(stable_);
        rate = rate_;
    }

    receive() external payable {}

    function setHaircut(uint256 bps) external {
        haircutBps = bps;
    }

    function setRate(uint256 r) external {
        rate = r;
    }

    function _out(uint256 amountIn, address[] calldata path) internal view returns (uint256) {
        if (path[0] == address(stable)) return (amountIn * 1e18) / rate;
        return (amountIn * rate) / 1e18;
    }

    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory a) {
        a = new uint256[](2);
        a[0] = amountIn;
        a[1] = _out(amountIn, path);
    }

    function swapExactETHForTokens(uint256 minOut, address[] calldata path, address to, uint256)
        external
        payable
        returns (uint256[] memory a)
    {
        uint256 out = (_out(msg.value, path) * (10_000 - haircutBps)) / 10_000;
        require(out >= minOut, "INSUFFICIENT_OUTPUT_AMOUNT");
        stable.transfer(to, out);
        a = new uint256[](2);
        a[0] = msg.value;
        a[1] = out;
    }

    function swapExactTokensForETH(uint256 amountIn, uint256 minOut, address[] calldata path, address to, uint256)
        external
        returns (uint256[] memory a)
    {
        uint256 out = (_out(amountIn, path) * (10_000 - haircutBps)) / 10_000;
        require(out >= minOut, "INSUFFICIENT_OUTPUT_AMOUNT");
        stable.transferFrom(msg.sender, address(this), amountIn);
        (bool ok,) = to.call{value: out}("");
        require(ok, "ETH_TRANSFER_FAILED");
        a = new uint256[](2);
        a[0] = amountIn;
        a[1] = out;
    }
}

/// Stand-in for the HTS system contract; installed at 0x167 with hardhat_setCode.
contract MockHTS {
    function associateToken(address, address) external pure returns (int64) {
        return 22;
    }
}
