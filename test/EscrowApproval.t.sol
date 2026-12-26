// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import "../contracts/AbundanceTreasuryEscrow.sol";

contract MockTusd8Approval is IERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "BALANCE");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "ALLOWANCE");
        require(balanceOf[from] >= amount, "BALANCE");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// ROADMAP A1.2 — two distinct keys, bound to chain and deadline, must sign.
contract EscrowApprovalTest is Test {
    MockTusd8Approval internal token;
    AbundanceTreasuryEscrow internal escrow;

    uint256 internal constant SPONSOR_PK = 0xA11CE;
    uint256 internal constant MANAGER_PK = 0xB0B;
    uint256 internal constant STRANGER_PK = 0xBAD;
    address internal sponsor = vm.addr(SPONSOR_PK);
    address internal manager = vm.addr(MANAGER_PK);
    address internal worker = address(0xCAFE);

    bytes32 internal constant ENTITY = bytes32(uint256(1));
    bytes32 internal constant PAYMENT_ID = bytes32(uint256(0x402));
    uint256 internal constant AMOUNT = 100 ether;
    uint256 internal constant NONCE = 7;
    uint256 internal constant DEADLINE = 2_000_000_000; // a long way off

    function setUp() public {
        token = new MockTusd8Approval();
        escrow = new AbundanceTreasuryEscrow(
            address(token), address(0xFEE1), address(0xFEE2)
        );
        vm.prank(sponsor);
        escrow.incorporateEntity(ENTITY, manager, address(0xD00D), 1_000 ether, 3_000 ether);
        token.mint(sponsor, 10_000 ether);
        vm.prank(sponsor);
        token.approve(address(escrow), type(uint256).max);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 allowlistDigest = escrow.allowlistChangeDigest(ENTITY, worker, true, 1, deadline);
        escrow.setPayeeAllowlist(
            ENTITY, worker, true, 1, deadline,
            _sig(SPONSOR_PK, allowlistDigest), _sig(MANAGER_PK, allowlistDigest)
        );
    }

    function _digest(uint256 deadline) internal view returns (bytes32) {
        return escrow.paymentApprovalDigest(ENTITY, PAYMENT_ID, worker, AMOUNT, NONCE, deadline);
    }

    function _sig(uint256 pk, bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _settle(bytes memory sponsorSig, bytes memory managerSig, uint256 deadline) internal {
        vm.prank(sponsor); // the entity's agent relays and pays
        escrow.settleX402PaymentWithApproval(
            ENTITY, PAYMENT_ID, worker, AMOUNT, NONCE, deadline, sponsorSig, managerSig
        );
    }

    function testSponsorAndManagerSettleAndNonceIsConsumed() public {
        bytes32 digest = _digest(DEADLINE);
        vm.expectEmit(true, true, true, true);
        emit AbundanceTreasuryEscrow.DirectX402SettledWithApproval(
            ENTITY, PAYMENT_ID, worker, AMOUNT, NONCE
        );
        _settle(_sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest), DEADLINE);

        assertEq(token.balanceOf(worker), AMOUNT);
        assertTrue(escrow.approvalNonceUsed(ENTITY, NONCE));
    }

    function testSignerOrderDoesNotMatter() public {
        bytes32 digest = _digest(DEADLINE);
        _settle(_sig(MANAGER_PK, digest), _sig(SPONSOR_PK, digest), DEADLINE);
        assertEq(token.balanceOf(worker), AMOUNT);
    }

    function testSameSignerTwiceIsRefused() public {
        bytes32 digest = _digest(DEADLINE);
        bytes memory sponsorSig = _sig(SPONSOR_PK, digest);
        vm.expectRevert("DUPLICATE_SIGNER");
        _settle(sponsorSig, sponsorSig, DEADLINE);
    }

    function testStrangerSignatureIsRefused() public {
        bytes32 digest = _digest(DEADLINE);
        vm.expectRevert("UNAUTHORIZED");
        _settle(_sig(STRANGER_PK, digest), _sig(MANAGER_PK, digest), DEADLINE);
    }

    function testExpiredApprovalIsRefused() public {
        uint256 deadline = 1_000;
        bytes32 digest = _digest(deadline);
        vm.warp(deadline + 1);
        vm.expectRevert("APPROVAL_EXPIRED");
        _settle(_sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest), deadline);
    }

    function testNonceCannotBeReplayed() public {
        bytes32 digest = _digest(DEADLINE);
        bytes memory sponsorSig = _sig(SPONSOR_PK, digest);
        bytes memory managerSig = _sig(MANAGER_PK, digest);
        _settle(sponsorSig, managerSig, DEADLINE);

        vm.expectRevert("NONCE_USED");
        _settle(sponsorSig, managerSig, DEADLINE);
    }

    function testApprovalSignedForAnotherChainIsRefused() public {
        bytes32 digest = _digest(DEADLINE);
        bytes memory sponsorSig = _sig(SPONSOR_PK, digest);
        bytes memory managerSig = _sig(MANAGER_PK, digest);

        // Same keys, same struct, same contract address, different chain id:
        // the domain separator moves and neither signature recovers a signer.
        vm.chainId(8453);
        vm.expectRevert("UNAUTHORIZED");
        _settle(sponsorSig, managerSig, DEADLINE);
    }

    function _rotate(address newManager, address newBeneficiary, uint256 nonce) internal {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest =
            escrow.roleRotationDigest(ENTITY, newManager, newBeneficiary, nonce, deadline);
        escrow.rotateRoles(
            ENTITY,
            newManager,
            newBeneficiary,
            nonce,
            deadline,
            _sig(SPONSOR_PK, digest),
            _sig(MANAGER_PK, digest)
        );
    }

    function testDualSignedRotationReplacesManagerAndBeneficiary() public {
        address newManager = vm.addr(0xCA11);
        address newBeneficiary = address(0xBEEF);

        vm.expectEmit(true, true, true, true);
        emit AbundanceTreasuryEscrow.RolesRotated(
            ENTITY, manager, newManager, address(0xD00D), newBeneficiary, 100
        );
        _rotate(newManager, newBeneficiary, 100);

        (,, address beneficiary,,,,,,,,,) = escrow.entities(ENTITY);
        assertEq(beneficiary, newBeneficiary);
    }

    function testOldManagerKeyStopsWorkingImmediately() public {
        address newManager = vm.addr(0xCA11);
        _rotate(newManager, address(0xBEEF), 101);

        // The old manager can no longer co-sign a settlement...
        bytes32 digest = _digest(DEADLINE);
        vm.expectRevert("UNAUTHORIZED");
        _settle(_sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest), DEADLINE);

        // ...and the new one can.
        _settle(_sig(SPONSOR_PK, digest), _sig(0xCA11, digest), DEADLINE);
        assertEq(token.balanceOf(worker), AMOUNT);
    }

    function testManagerAloneCannotRotateRoles() public {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest =
            escrow.roleRotationDigest(ENTITY, address(0xCA11), address(0xBEEF), 102, deadline);
        vm.expectRevert("UNAUTHORIZED");
        escrow.rotateRoles(
            ENTITY,
            address(0xCA11),
            address(0xBEEF),
            102,
            deadline,
            _sig(MANAGER_PK, digest),
            _sig(STRANGER_PK, digest)
        );
    }

    function testPayeeMustStillBeAllowlisted() public {
        token.mint(address(0xDEAD), 10_000 ether);
        bytes32 digest =
            escrow.paymentApprovalDigest(ENTITY, PAYMENT_ID, address(0xDEAD), AMOUNT, NONCE, DEADLINE);
        vm.expectRevert("PAYEE_NOT_ALLOWLISTED");
        vm.prank(sponsor);
        escrow.settleX402PaymentWithApproval(
            ENTITY,
            PAYMENT_ID,
            address(0xDEAD),
            AMOUNT,
            NONCE,
            DEADLINE,
            _sig(SPONSOR_PK, digest),
            _sig(MANAGER_PK, digest)
        );
    }

    function testPerTransactionCapStillApplies() public {
        uint256 overCap = 1_001 ether;
        token.mint(sponsor, overCap);
        bytes32 digest =
            escrow.paymentApprovalDigest(ENTITY, PAYMENT_ID, worker, overCap, NONCE, DEADLINE);
        vm.expectRevert("EXCEEDS_PER_TX_CAP");
        vm.prank(sponsor);
        escrow.settleX402PaymentWithApproval(
            ENTITY,
            PAYMENT_ID,
            worker,
            overCap,
            NONCE,
            DEADLINE,
            _sig(SPONSOR_PK, digest),
            _sig(MANAGER_PK, digest)
        );
    }

    function testSamePaymentIdWithDistinctNoncesIsRefused() public {
        bytes32 digest = _digest(DEADLINE);
        _settle(_sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest), DEADLINE);

        uint256 nextNonce = NONCE + 1;
        bytes32 nextDigest = escrow.paymentApprovalDigest(ENTITY, PAYMENT_ID, worker, AMOUNT, nextNonce, DEADLINE);
        vm.prank(sponsor);
        vm.expectRevert("PAYMENT_ID_USED");
        escrow.settleX402PaymentWithApproval(
            ENTITY,
            PAYMENT_ID,
            worker,
            AMOUNT,
            nextNonce,
            DEADLINE,
            _sig(SPONSOR_PK, nextDigest),
            _sig(MANAGER_PK, nextDigest)
        );
        assertEq(token.balanceOf(worker), AMOUNT);
    }

    function testSamePaymentIdIsRefusedOnTheSingleKeyPathAfterApproval() public {
        bytes32 digest = _digest(DEADLINE);
        _settle(_sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest), DEADLINE);

        vm.prank(sponsor);
        vm.expectRevert("PAYMENT_ID_USED");
        escrow.settleX402Payment(ENTITY, PAYMENT_ID, worker, AMOUNT);
        assertEq(token.balanceOf(worker), AMOUNT);
    }
}
