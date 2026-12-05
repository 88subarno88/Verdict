// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A signed verdict: a VerdictMarket on Hedera approved this action at
/// this size. The attester (the Verdict keeper) signs it only for a market that
/// is approved and still inside its execution window, for one consumer contract
/// on one chain (EIP-712 domain), and only for one consumer per market.
struct Verdict {
    uint256 sourceChainId; // chain of the deciding market (296 = Hedera testnet)
    address market; // the deciding VerdictMarket, so ids of different deployments never collide
    uint256 marketId; // market id there
    bytes32 actionHash; // the market's actionHash (hash of the proposal text published on HCS)
    uint8 side; // 0 = buy the risk asset, 1 = sell it
    uint256 maxAmountIn; // approved size, in this consumer's input-token units
    uint64 expiry; // unix seconds: the end of the market's execution window
    address agent; // the only address that may use it (0 = any)
}

/// @title VerdictGate
/// @notice Shared verifier for the Verdict attestation, used by the Uniswap v4
/// VerdictHook and by VerdictGatedVault (Tachi). An action passes only with a
/// valid signature from the attester, before expiry, on the approved side, by the
/// named agent, and within the approved size. Spending is tracked per market, so
/// an approval cannot be replayed or split past its size.
abstract contract VerdictGate {
    bytes32 public constant VERDICT_TYPEHASH = keccak256(
        "Verdict(uint256 sourceChainId,address market,uint256 marketId,bytes32 actionHash,uint8 side,uint256 maxAmountIn,uint64 expiry,address agent)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    address public immutable attester;
    /// @notice input already spent against each approval, keyed by
    ///         keccak256(abi.encode(sourceChainId, market, marketId))
    mapping(bytes32 => uint256) public spent;

    event VerdictUsed(
        uint256 indexed marketId, bytes32 indexed actionHash, address indexed agent, uint8 side, uint256 amount, uint256 spentTotal
    );

    error NoVerdict();
    error BadSignature(address recovered);
    error Expired(uint64 expiry);
    error WrongSide(uint8 approved, uint8 attempted);
    error WrongAgent(address approved, address caller);
    error OverBudget(uint256 requested, uint256 left);

    constructor(address attester_) {
        require(attester_ != address(0), "attester");
        attester = attester_;
    }

    /// @dev Computed on every call so it is right at a CREATE2 address and after a chain split.
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("Verdict"), keccak256("1"), block.chainid, address(this)));
    }

    function verdictDigest(Verdict memory v) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                VERDICT_TYPEHASH, v.sourceChainId, v.market, v.marketId, v.actionHash, v.side, v.maxAmountIn, v.expiry, v.agent
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @dev ecrecover with the usual guards (65 bytes, v in {27, 28}, low s against malleability).
    /// Returns address(0) for anything invalid. Small on purpose: Tachi caps a deploy at 1M gas.
    function _recover(bytes32 digest, bytes memory sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _useVerdict(Verdict memory v, bytes memory sig, uint8 side, address agent, uint256 amount) internal {
        address r = _recover(verdictDigest(v), sig);
        if (r != attester) revert BadSignature(r);
        if (block.timestamp > v.expiry) revert Expired(v.expiry);
        if (v.side != side) revert WrongSide(v.side, side);
        if (v.agent != address(0) && v.agent != agent) revert WrongAgent(v.agent, agent);
        bytes32 key = keccak256(abi.encode(v.sourceChainId, v.market, v.marketId));
        uint256 used = spent[key];
        uint256 left = v.maxAmountIn > used ? v.maxAmountIn - used : 0;
        if (amount > left) revert OverBudget(amount, left);
        spent[key] = used + amount;
        emit VerdictUsed(v.marketId, v.actionHash, agent, side, amount, used + amount);
    }
}
