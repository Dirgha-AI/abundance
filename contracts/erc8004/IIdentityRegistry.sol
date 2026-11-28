// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * ERC-8004 identity registry surface used by the reputation and validation
 * registries. Kept separate so the implementations can be read against the EIP
 * without pulling the whole ERC-721 interface in.
 */
interface IIdentityRegistry {
    function ownerOf(uint256 tokenId) external view returns (address);
    function getApproved(uint256 tokenId) external view returns (address);
    function isApprovedForAll(address owner, address operator) external view returns (bool);
    function isAuthorizedOrOwner(address spender, uint256 agentId) external view returns (bool);
}
