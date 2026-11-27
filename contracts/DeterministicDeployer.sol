// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/**
 * @title DeterministicDeployer
 * @notice CREATE2 addressing through the canonical Arachnid deterministic-deployment-proxy.
 * @dev The proxy is Unlicense (public domain): call it with `salt || initCode` and it CREATE2s
 *      the init code. It is deployed at the same address on many chains, so the same salt and
 *      init code land the contract at one address everywhere it exists.
 *
 *      Never `pcaversaccio/createx` (AGPL-3.0) and never `eth-infinitism/account-abstraction`
 *      (GPL-3.0) for this: the proxy is a few dozen bytes with no licence obligation.
 */
library DeterministicDeployer {
    /// @dev `Arachnid/deterministic-deployment-proxy`, the canonical CREATE2 deployer.
    address internal constant PROXY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    /// @dev Bumped whenever the deployed contract's ABI changes. It is part of every salt, so a
    ///      new version cannot quietly claim the previous version's address.
    string internal constant CONTRACT_VERSION = "0.1.0";

    error ProxyMissing(address proxy);
    error ProxyDeployFailed(bytes reason);
    error NothingDeployed(address predicted);

    /// @dev Salt from the contract name and version, so one name and version means one address.
    function salt(string memory contractName) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(contractName, "@", CONTRACT_VERSION));
    }

    /// @dev What the proxy deploys: the creation code followed by the ABI-encoded constructor args.
    function initCode(bytes memory creationCode, bytes memory constructorArgs)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(creationCode, constructorArgs);
    }

    /// @dev The CREATE2 address the proxy produces, computed before any transaction is sent.
    function predict(bytes32 salt_, bytes memory code) internal pure returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), PROXY, salt_, keccak256(code)))))
        );
    }

    /// @dev The proxy's calldata: the salt, then the init code. There is no selector.
    function proxyCallData(bytes32 salt_, bytes memory code) internal pure returns (bytes memory) {
        return abi.encodePacked(salt_, code);
    }
}
