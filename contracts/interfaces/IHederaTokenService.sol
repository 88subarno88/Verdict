// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal slice of the Hedera Token Service system contract at 0x167.
interface IHederaTokenService {
    function associateToken(address account, address token) external returns (int64 responseCode);
}

library HederaResponseCodes {
    int64 internal constant SUCCESS = 22;
    int64 internal constant TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT = 194;
}
