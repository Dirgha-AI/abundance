// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC8004ReputationRegistry} from "../contracts/ERC8004ReputationRegistry.sol";

/// @notice Regression tests for the reputation registry's write authorization.
/// @dev Before these existed, `onlySponsorOrManager` had an empty body, so any
///      address could rewrite any agent's reputation and clear the trust threshold.
contract ReputationRegistryAuthTest is Test {
    ERC8004ReputationRegistry internal registry;

    address internal admin = address(this);
    address internal sponsor = address(0xA11CE);
    address internal manager = address(0xB0B);
    address internal attacker = address(0xBAD);

    bytes32 internal constant AGENT = keccak256("agent-under-test");

    function setUp() public {
        registry = new ERC8004ReputationRegistry();
        vm.prank(admin);
        registry.registerAgent(AGENT, 80);
    }

    function testAdminSeedsInitialScore() public view {
        (uint256 score,) = registry.reputationOf(AGENT);
        assertEq(score, 80, "admin seed not applied");
    }

    function testUnrelatedAddressCannotRewriteScore() public {
        vm.prank(attacker);
        vm.expectRevert("NOT_SPONSOR_OR_MANAGER");
        registry.updateReputation(AGENT, 99);
    }

    function testAuthorityCanUpdateScore() public {
        vm.prank(admin);
        registry.setAgentAuthority(AGENT, manager);

        vm.prank(manager);
        registry.updateReputation(AGENT, 55);

        (uint256 score,) = registry.reputationOf(AGENT);
        assertEq(score, 55, "authority update did not apply");
    }

    function testSelfRegistrationCannotMintTrust() public {
        bytes32 fresh = keccak256("fresh-agent");
        vm.prank(attacker);
        registry.registerAgent(fresh, 100);

        (uint256 score,) = registry.reputationOf(fresh);
        assertEq(score, 0, "self-registration seeded a trusted score");
        assertFalse(registry.isTrusted(fresh), "self-registered agent is trusted");
    }

    function testSelfRegisteredAgentIsItsOwnAuthority() public {
        bytes32 fresh = keccak256("fresh-agent");
        vm.prank(attacker);
        registry.registerAgent(fresh, 0);
        assertEq(registry.agentAuthority(fresh), attacker, "registrant is not the authority");

        vm.prank(attacker);
        registry.updateReputation(fresh, 42);
        (uint256 score,) = registry.reputationOf(fresh);
        assertEq(score, 42, "authority could not update its own agent");
    }

    function testOnlyAdminOrAuthorityCanReassignAuthority() public {
        vm.prank(attacker);
        vm.expectRevert("NOT_SPONSOR_OR_MANAGER");
        registry.setAgentAuthority(AGENT, attacker);

        vm.prank(admin);
        vm.expectRevert("ZERO_AUTHORITY");
        registry.setAgentAuthority(AGENT, address(0));

        vm.prank(admin);
        registry.setAgentAuthority(AGENT, sponsor);
        assertEq(registry.agentAuthority(AGENT), sponsor, "admin reassignment failed");
    }
}
