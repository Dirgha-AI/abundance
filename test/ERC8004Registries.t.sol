// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityRegistry} from "../contracts/erc8004/IdentityRegistry.sol";
import {ReputationRegistry} from "../contracts/erc8004/ReputationRegistry.sol";
import {ValidationRegistry} from "../contracts/erc8004/ValidationRegistry.sol";

/**
 * @notice ERC-8004 as the canonical clients call it.
 *
 * Every assertion is a rule from the ERC: ids start at 0 and are ERC-721 tokens,
 * `agentWallet` is cleared on transfer and writable only through the signed
 * setter, self-feedback is refused, a feedback index is 1-based and revocable,
 * the summary normalises `valueDecimals`, only the named validator may answer a
 * request, and responses are capped at 100.
 */
contract ERC8004RegistriesTest is Test {
    IdentityRegistry internal identity;
    ReputationRegistry internal reputation;
    ValidationRegistry internal validation;

    address internal agentOwner = address(0xA11CE);
    address internal client = address(0xC11E);
    address internal otherClient = address(0xD00D);
    address internal validator = address(0xAA11);

    function setUp() public {
        identity = new IdentityRegistry();
        reputation = new ReputationRegistry(address(identity));
        validation = new ValidationRegistry(address(identity));
    }

    // ---------------------------------------------------------------- identity

    function testRegisterMintsTokenZeroAndSetsTheWallet() public {
        vm.prank(agentOwner);
        uint256 agentId = identity.register();

        assertEq(agentId, 0, "first agent id is not 0");
        assertEq(identity.ownerOf(agentId), agentOwner, "owner not set");
        assertEq(identity.getAgentWallet(agentId), agentOwner, "agentWallet not the registrant");
        assertEq(identity.tokenURI(agentId), "", "unexpected token uri");
    }

    function testRegisterWithUriAndMetadata() public {
        IdentityRegistry.MetadataEntry[] memory entries = new IdentityRegistry.MetadataEntry[](1);
        entries[0] = IdentityRegistry.MetadataEntry("name", bytes("Abundance Agent"));

        vm.prank(agentOwner);
        uint256 agentId = identity.register("ipfs://agent.json", entries);

        assertEq(identity.tokenURI(agentId), "ipfs://agent.json", "token uri not stored");
        assertEq(identity.getMetadata(agentId, "name"), bytes("Abundance Agent"), "metadata not stored");
        assertEq(identity.getAgentWallet(agentId), agentOwner, "wallet not set");
    }

    function testReservedAgentWalletKeyCannotBeSetThroughMetadata() public {
        vm.startPrank(agentOwner);
        uint256 agentId = identity.register();
        vm.expectRevert("reserved key");
        identity.setMetadata(agentId, "agentWallet", abi.encodePacked(address(0xBAD)));
        vm.stopPrank();
    }

    function testOnlyTheOwnerOrOperatorMayWriteMetadata() public {
        vm.prank(agentOwner);
        uint256 agentId = identity.register();

        vm.prank(otherClient);
        vm.expectRevert("Not authorized");
        identity.setMetadata(agentId, "name", bytes("hijacked"));

        vm.prank(agentOwner);
        identity.approve(otherClient, agentId);
        vm.prank(otherClient);
        identity.setMetadata(agentId, "name", bytes("delegated"));
        assertEq(identity.getMetadata(agentId, "name"), bytes("delegated"), "approved operator refused");
    }

    function testTransferClearsTheVerifiedWallet() public {
        vm.prank(agentOwner);
        uint256 agentId = identity.register();
        assertEq(identity.getAgentWallet(agentId), agentOwner, "wallet not set before transfer");

        vm.prank(agentOwner);
        identity.transferFrom(agentOwner, otherClient, agentId);

        assertEq(identity.getAgentWallet(agentId), address(0), "wallet followed the token");
        assertEq(identity.ownerOf(agentId), otherClient, "owner did not move");
    }

    function testSetAgentWalletRequiresTheNewWalletsSignature() public {
        vm.prank(agentOwner);
        uint256 agentId = identity.register();

        (address newWallet, uint256 pk) = makeAddrAndKey("new-wallet");
        uint256 deadline = block.timestamp + 60;

        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)"),
                agentId,
                newWallet,
                agentOwner,
                deadline
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                keccak256(
                    abi.encode(
                        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                        keccak256("ERC8004IdentityRegistry"),
                        keccak256("1"),
                        block.chainid,
                        address(identity)
                    )
                ),
                structHash
            )
        );

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        bytes memory signature = abi.encodePacked(r, s, v);

        // A signature from someone else is refused.
        (uint8 badV, bytes32 badR, bytes32 badS) = vm.sign(0xBAD, digest);
        vm.prank(agentOwner);
        vm.expectRevert("invalid wallet sig");
        identity.setAgentWallet(agentId, newWallet, deadline, abi.encodePacked(badR, badS, badV));

        // The new wallet's own signature is accepted.
        vm.prank(agentOwner);
        identity.setAgentWallet(agentId, newWallet, deadline, signature);
        assertEq(identity.getAgentWallet(agentId), newWallet, "verified wallet not stored");

        // And it can be unset.
        vm.prank(agentOwner);
        identity.unsetAgentWallet(agentId);
        assertEq(identity.getAgentWallet(agentId), address(0), "wallet not unset");
    }

    function testExpiredOrFarDeadlineIsRefused() public {
        vm.prank(agentOwner);
        uint256 agentId = identity.register();
        (address newWallet, ) = makeAddrAndKey("new-wallet");

        vm.prank(agentOwner);
        vm.expectRevert("expired");
        identity.setAgentWallet(agentId, newWallet, block.timestamp - 1, "");

        vm.prank(agentOwner);
        vm.expectRevert("deadline too far");
        identity.setAgentWallet(agentId, newWallet, block.timestamp + 1 days, "");
    }

    function testIsAuthorizedOrOwnerMirrors721Approvals() public {
        vm.prank(agentOwner);
        uint256 agentId = identity.register();

        assertTrue(identity.isAuthorizedOrOwner(agentOwner, agentId), "owner not authorized");
        assertFalse(identity.isAuthorizedOrOwner(otherClient, agentId), "stranger authorized");

        vm.prank(agentOwner);
        identity.setApprovalForAll(client, true);
        assertTrue(identity.isAuthorizedOrOwner(client, agentId), "operator not authorized");

        vm.expectRevert();
        identity.isAuthorizedOrOwner(client, 999);
    }

    // -------------------------------------------------------------- reputation

    function _registeredAgent() internal returns (uint256 agentId) {
        vm.prank(agentOwner);
        agentId = identity.register();
    }

    function _feedback(uint256 agentId, address from, int128 value, uint8 decimals) internal {
        vm.prank(from);
        reputation.giveFeedback(agentId, value, decimals, "quality", "", "", "", bytes32(0));
    }

    function testSelfFeedbackIsRefusedForOwnerAndOperator() public {
        uint256 agentId = _registeredAgent();

        vm.prank(agentOwner);
        vm.expectRevert("Self-feedback not allowed");
        reputation.giveFeedback(agentId, 100, 0, "quality", "", "", "", bytes32(0));

        vm.prank(agentOwner);
        identity.setApprovalForAll(client, true);
        vm.prank(client);
        vm.expectRevert("Self-feedback not allowed");
        reputation.giveFeedback(agentId, 100, 0, "quality", "", "", "", bytes32(0));
    }

    function testFeedbackOnAnUnknownAgentReverts() public {
        vm.prank(client);
        vm.expectRevert();
        reputation.giveFeedback(999, 10, 0, "", "", "", "", bytes32(0));
    }

    function testFeedbackIndexStartsAtOneAndIsRevocable() public {
        uint256 agentId = _registeredAgent();
        _feedback(agentId, client, 80, 0);
        _feedback(agentId, client, 40, 0);

        assertEq(reputation.getLastIndex(agentId, client), 2, "index not 1-based");

        (int128 value, uint8 decimals, string memory tag1, , bool revoked) = reputation.readFeedback(agentId, client, 1);
        assertEq(value, 80, "wrong value");
        assertEq(decimals, 0, "wrong decimals");
        assertEq(tag1, "quality", "wrong tag");
        assertFalse(revoked, "fresh feedback marked revoked");

        vm.prank(client);
        reputation.revokeFeedback(agentId, 1);

        (, , , , revoked) = reputation.readFeedback(agentId, client, 1);
        assertTrue(revoked, "feedback not revoked");

        vm.prank(client);
        vm.expectRevert("Already revoked");
        reputation.revokeFeedback(agentId, 1);

        vm.prank(client);
        vm.expectRevert("index out of bounds");
        reputation.revokeFeedback(agentId, 3);
    }

    function testSummaryAveragesNormalisedDecimalsAndSkipsRevoked() public {
        uint256 agentId = _registeredAgent();
        _feedback(agentId, client, 80, 0); // 80.0
        _feedback(agentId, otherClient, 9000, 2); // 90.00
        _feedback(agentId, otherClient, 10, 0); // revoked below

        vm.prank(otherClient);
        reputation.revokeFeedback(agentId, 2);

        address[] memory clients = new address[](2);
        clients[0] = client;
        clients[1] = otherClient;

        (uint64 count, int128 summary, uint8 decimals) = reputation.getSummary(agentId, clients, "", "");
        assertEq(count, 2, "revoked feedback counted");
        assertEq(summary, 85, "average not normalised");
        assertEq(decimals, 0, "mode decimals wrong");
    }

    function testSummaryRequiresAnExplicitClientSet() public {
        uint256 agentId = _registeredAgent();
        address[] memory none = new address[](0);
        vm.expectRevert("clientAddresses required");
        reputation.getSummary(agentId, none, "", "");
    }

    function testResponsesAreCountedPerResponder() public {
        uint256 agentId = _registeredAgent();
        _feedback(agentId, client, 70, 0);

        vm.prank(agentOwner);
        reputation.appendResponse(agentId, client, 1, "ipfs://response.json", bytes32(0));
        vm.prank(agentOwner);
        reputation.appendResponse(agentId, client, 1, "ipfs://response-2.json", bytes32(0));
        vm.prank(otherClient);
        reputation.appendResponse(agentId, client, 1, "ipfs://response-3.json", bytes32(0));

        assertEq(reputation.getResponseCount(agentId, client, 1, new address[](0)), 3, "all responses");

        address[] memory responders = new address[](1);
        responders[0] = agentOwner;
        assertEq(reputation.getResponseCount(agentId, client, 1, responders), 2, "per responder");

        vm.prank(agentOwner);
        vm.expectRevert("Empty URI");
        reputation.appendResponse(agentId, client, 1, "", bytes32(0));
    }

    function testClientsAndReadAllFeedback() public {
        uint256 agentId = _registeredAgent();
        _feedback(agentId, client, 60, 0);
        _feedback(agentId, otherClient, 90, 0);

        address[] memory listed = reputation.getClients(agentId);
        assertEq(listed.length, 2, "clients not tracked");

        (
            address[] memory clients,
            uint64[] memory indexes,
            int128[] memory values,
            ,
            ,
            ,
            bool[] memory revoked
        ) = reputation.readAllFeedback(agentId, new address[](0), "", "", false);
        assertEq(clients.length, 2, "readAllFeedback length");
        assertEq(indexes[0], 1, "index not 1");
        assertEq(values[1], 90, "value missing");
        assertFalse(revoked[0], "unexpected revocation");
    }

    // -------------------------------------------------------------- validation

    function testOnlyTheAgentOwnerMayOpenAValidationRequest() public {
        uint256 agentId = _registeredAgent();
        bytes32 requestHash = keccak256("request-1");

        vm.prank(otherClient);
        vm.expectRevert("Not authorized");
        validation.validationRequest(validator, agentId, "ipfs://request.json", requestHash);

        vm.prank(agentOwner);
        validation.validationRequest(validator, agentId, "ipfs://request.json", requestHash);
        assertEq(validation.getAgentValidations(agentId).length, 1, "request not recorded");

        vm.prank(agentOwner);
        vm.expectRevert("exists");
        validation.validationRequest(validator, agentId, "ipfs://request.json", requestHash);
    }

    function testOnlyTheNamedValidatorMayRespondAndResultsAreBounded() public {
        uint256 agentId = _registeredAgent();
        bytes32 requestHash = keccak256("request-2");

        vm.prank(agentOwner);
        validation.validationRequest(validator, agentId, "ipfs://request.json", requestHash);

        vm.prank(otherClient);
        vm.expectRevert("not validator");
        validation.validationResponse(requestHash, 90, "", bytes32(0), "tee");

        vm.prank(validator);
        vm.expectRevert("resp>100");
        validation.validationResponse(requestHash, 101, "", bytes32(0), "tee");

        vm.prank(validator);
        validation.validationResponse(requestHash, 90, "ipfs://response.json", bytes32(0), "tee");

        (address validatorAddress, uint256 returnedAgentId, uint8 response, , string memory tag, ) = validation
            .getValidationStatus(requestHash);
        assertEq(validatorAddress, validator, "validator lost");
        assertEq(returnedAgentId, agentId, "agent lost");
        assertEq(response, 90, "response lost");
        assertEq(tag, "tee", "tag lost");
    }

    function testSummaryAveragesAnsweredRequests() public {
        uint256 agentId = _registeredAgent();
        bytes32[] memory hashes = new bytes32[](2);
        hashes[0] = keccak256("request-3");
        hashes[1] = keccak256("request-4");

        vm.startPrank(agentOwner);
        validation.validationRequest(validator, agentId, "", hashes[0]);
        validation.validationRequest(otherClient, agentId, "", hashes[1]);
        vm.stopPrank();

        vm.prank(validator);
        validation.validationResponse(hashes[0], 80, "", bytes32(0), "tee");
        // The second request is still unanswered and must not be counted.

        (uint64 count, uint8 avg) = validation.getSummary(agentId, new address[](0), "");
        assertEq(count, 1, "unanswered request counted");
        assertEq(avg, 80, "average wrong");

        (count, avg) = validation.getSummary(agentId, new address[](0), "zk");
        assertEq(count, 0, "tag filter ignored");
        assertEq(avg, 0, "average should be zero without matches");
    }
}
