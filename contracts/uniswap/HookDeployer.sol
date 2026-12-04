// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice CREATE2 factory: v4 reads a hook's permissions from the low bits of
/// its address, so the hook must land on an address mined for those bits.
contract HookDeployer {
    event Deployed(address addr, bytes32 salt);

    function deploy(bytes32 salt, bytes calldata initCode) external returns (address addr) {
        bytes memory code = initCode;
        assembly {
            addr := create2(0, add(code, 0x20), mload(code), salt)
        }
        require(addr != address(0), "create2 failed");
        emit Deployed(addr, salt);
    }
}
