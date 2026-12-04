// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Small ERC-20 for Tachi signet. Tachi contracts hold no native BTC, so
/// the vault's assets are tokens; the whole supply goes to the deployer.
/// Kept compact: a Tachi transaction may use at most 1,000,000 gas.
contract MiniToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_, uint256 supply) {
        name = name_;
        symbol = symbol_;
        totalSupply = supply;
        balanceOf[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            require(a >= value, "allowance");
            allowance[from][msg.sender] = a - value;
        }
        _move(from, to, value);
        return true;
    }

    function _move(address from, address to, uint256 value) private {
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

/// @notice Constant-product pool (x·y = k, 0.3% fee) for the Tachi demo: the
/// venue the gated vault trades on. Liquidity is seeded by its owner, no LP shares.
contract MiniPool {
    MiniToken public immutable token0; // the risk asset
    MiniToken public immutable token1; // the stable asset
    address public immutable owner;
    uint256 public reserve0;
    uint256 public reserve1;

    event Swap(address indexed by, bool zeroForOne, uint256 amountIn, uint256 amountOut, address to);

    constructor(MiniToken t0, MiniToken t1) {
        token0 = t0;
        token1 = t1;
        owner = msg.sender;
    }

    function addLiquidity(uint256 a0, uint256 a1) external {
        require(msg.sender == owner, "owner");
        require(token0.transferFrom(msg.sender, address(this), a0) && token1.transferFrom(msg.sender, address(this), a1), "pull");
        reserve0 += a0;
        reserve1 += a1;
    }

    function getAmountOut(bool zeroForOne, uint256 amountIn) public view returns (uint256) {
        (uint256 rIn, uint256 rOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        uint256 x = amountIn * 997;
        return (x * rOut) / (rIn * 1000 + x);
    }

    function swap(bool zeroForOne, uint256 amountIn, uint256 minOut, address to) external returns (uint256 out) {
        out = getAmountOut(zeroForOne, amountIn);
        require(out >= minOut && out > 0, "slippage");
        (MiniToken tIn, MiniToken tOut) = zeroForOne ? (token0, token1) : (token1, token0);
        require(tIn.transferFrom(msg.sender, address(this), amountIn), "pull");
        require(tOut.transfer(to, out), "push");
        if (zeroForOne) {
            reserve0 += amountIn;
            reserve1 -= out;
        } else {
            reserve1 += amountIn;
            reserve0 -= out;
        }
        emit Swap(msg.sender, zeroForOne, amountIn, out, to);
    }
}
