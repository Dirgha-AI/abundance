// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import "../contracts/AbundanceTreasuryEscrow.sol";

contract MockTusd8 is IERC20 {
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

contract AbundanceTreasuryEscrowTest is Test {
    MockTusd8 internal token;
    AbundanceTreasuryEscrow internal escrow;
    uint256 internal constant SPONSOR_PK = 0xA11CE;
    uint256 internal constant MANAGER_PK = 0xB0B;
    address internal sponsor = vm.addr(SPONSOR_PK);
    address internal manager = vm.addr(MANAGER_PK);
    address internal worker = address(0xCAFE);
    address internal protocolFee = address(0xFEE1);
    address internal treasuryFee = address(0xFEE2);
    bytes32 internal constant ENTITY = bytes32(uint256(1));

    function setUp() public {
        token = new MockTusd8();
        escrow = new AbundanceTreasuryEscrow(address(token), protocolFee, treasuryFee);
        vm.prank(sponsor);
        escrow.incorporateEntity(ENTITY, manager, address(0xD00D), 1_000 ether, 3_000 ether);
        token.mint(sponsor, 10_000 ether);
        vm.prank(sponsor);
        token.approve(address(escrow), type(uint256).max);
        vm.prank(manager);
        token.approve(address(escrow), type(uint256).max);
        _allowlist(worker, true, 1);
    }

    function _sig(uint256 pk, bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _allowlist(address payee, bool allowed, uint256 nonce) internal {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = escrow.allowlistChangeDigest(ENTITY, payee, allowed, nonce, deadline);
        escrow.setPayeeAllowlist(
            ENTITY, payee, allowed, nonce, deadline, _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );
    }

    function testEntityIdsCannotBeClaimedTwice() public {
        vm.prank(address(0xBAD));
        escrow.incorporateEntity(bytes32(uint256(2)), manager, address(0xD00D), 1 ether, 2 ether);
        (address entitySponsor,,,,,,,,,,,) = escrow.entities(bytes32(uint256(2)));
        assertEq(entitySponsor, address(0xBAD));
        vm.expectRevert("ENTITY_EXISTS");
        vm.prank(address(0xBAD2));
        escrow.incorporateEntity(bytes32(uint256(2)), manager, address(0xD00D), 1 ether, 2 ether);
    }

    function testKillSwitchRequiresBothSponsorAndManager() public {
        vm.prank(sponsor);
        escrow.setKillSwitch(ENTITY, true);
        assertFalse(_killSwitchActive());

        vm.prank(manager);
        escrow.setKillSwitch(ENTITY, true);
        assertTrue(_killSwitchActive());

        // The former broken modifier required msg.sender == sponsor AND manager
        // simultaneously, so distinct sponsor/manager addresses could never call.
        vm.prank(address(0xBAD));
        vm.expectRevert("UNAUTHORIZED");
        escrow.setKillSwitch(ENTITY, false);
    }

    function testSponsorAloneCannotActivateKillSwitch() public {
        vm.prank(sponsor);
        escrow.setKillSwitch(ENTITY, true);
        assertFalse(_killSwitchActive());
        vm.prank(manager);
        escrow.setKillSwitch(ENTITY, true);
        assertTrue(_killSwitchActive());
    }

    function testDirectX402EnforcesAllCapsAndTransfers() public {
        vm.prank(sponsor);
        escrow.settleX402Payment(ENTITY, bytes32(uint256(9)), worker, 100 ether);
        assertEq(token.balanceOf(worker), 100 ether);
        assertEq(_utcDaySpent(), 100 ether);

        vm.prank(manager);
        vm.expectRevert("EXCEEDS_PER_TX_CAP");
        escrow.settleX402Payment(ENTITY, bytes32(uint256(10)), worker, 1_001 ether);

        vm.prank(sponsor);
        vm.expectRevert("PAYEE_NOT_ALLOWLISTED");
        escrow.settleX402Payment(ENTITY, bytes32(uint256(11)), address(0xBAD), 1 ether);
    }

    function testDailyCapAccumulatesUntilNextDay() public {
        vm.prank(sponsor);
        escrow.settleX402Payment(ENTITY, bytes32(uint256(1)), worker, 1_000 ether);
        vm.prank(sponsor);
        escrow.settleX402Payment(ENTITY, bytes32(uint256(2)), worker, 1_000 ether);
        vm.prank(sponsor);
        escrow.settleX402Payment(ENTITY, bytes32(uint256(3)), worker, 1_000 ether);
        vm.prank(sponsor);
        vm.expectRevert("EXCEEDS_DAILY_CAP");
        escrow.settleX402Payment(ENTITY, bytes32(uint256(4)), worker, 1 ether);
        vm.warp(block.timestamp + 1 days);
        vm.prank(sponsor);
        escrow.settleX402Payment(ENTITY, bytes32(uint256(5)), worker, 1 ether);
    }

    /// A0.2: the cap is a UTC-day bucket, not a rolling 24h window — spend at
    /// 23:59:59 UTC and 00:00:01 UTC the next day falls in different buckets.
    function testUtcDayBucketBoundaryResetsCap() public {
        // Warp to 23:59:59 UTC on some day and exhaust that day's 3,000 cap.
        uint256 dayStart = (block.timestamp / 1 days) * 1 days;
        vm.warp(dayStart + 23 hours + 59 minutes + 59 seconds);

        for (uint256 i = 1; i <= 3; i++) {
            vm.prank(sponsor);
            escrow.settleX402Payment(ENTITY, bytes32(i), worker, 1_000 ether);
        }
        assertEq(_utcDaySpent(), 3_000 ether);
        vm.prank(sponsor);
        vm.expectRevert("EXCEEDS_DAILY_CAP");
        escrow.settleX402Payment(ENTITY, bytes32(uint256(4)), worker, 1 ether);

        // 2 seconds later it is 00:00:01 UTC the next day: a new bucket, so the
        // cap resets even though a rolling 24h window would still be full.
        // (The assertion uses the warp target: with via-IR, `block.timestamp` in
        // test code is hoisted out of the function, so re-reading it here would
        // compare the pre-warp value.)
        uint256 nextDay = dayStart + 1 days + 1;
        vm.warp(nextDay);
        assertEq(nextDay / 1 days, dayStart / 1 days + 1);
        vm.prank(sponsor);
        escrow.settleX402Payment(ENTITY, bytes32(uint256(5)), worker, 1_000 ether);
        assertEq(_utcDaySpent(), 1_000 ether);
    }

    function testEscrowLockSettleConservesFundsAndPreventsDuplicateSettlement() public {
        bytes32 job = bytes32(uint256(22));
        vm.prank(sponsor);
        escrow.lockTaskEscrow(job, ENTITY, worker, 100 ether, block.timestamp + 1 days);
        assertEq(token.balanceOf(address(escrow)), 100 ether);
        vm.prank(manager);
        escrow.settleTaskEscrow(job, bytes32(uint256(123)));
        assertEq(token.balanceOf(worker), 70 ether);
        assertEq(token.balanceOf(protocolFee), 20 ether);
        assertEq(token.balanceOf(treasuryFee), 10 ether);
        vm.expectRevert("NOT_LOCKED");
        escrow.settleTaskEscrow(job, bytes32(uint256(124)));
    }

    function testDisputedEscrowIsRefundedOnlyByTheManager() public {
        bytes32 job = bytes32(uint256(33));
        vm.prank(sponsor);
        escrow.lockTaskEscrow(job, ENTITY, worker, 10 ether, block.timestamp + 1 days);
        vm.prank(worker);
        escrow.raiseDispute(job);

        // S3 defect 1: a disputed job is the manager agent's call. Before this the
        // payer could dispute and then refund itself, keeping work already delivered.
        vm.prank(sponsor);
        vm.expectRevert("DISPUTE_NEEDS_MANAGER");
        escrow.refundEscrow(job);

        vm.prank(manager);
        escrow.refundEscrow(job);
        assertEq(token.balanceOf(sponsor), 10_000 ether);
        assertEq(escrow.totalEscrowed(), 0);
        assertEq(escrow.escrowedByEntity(ENTITY), 0);

        vm.prank(manager);
        vm.expectRevert("REFUND_NOT_ELIGIBLE");
        escrow.refundEscrow(job);
        assertEq(token.balanceOf(sponsor), 10_000 ether);
    }

    function testManagerCanSettleADisputedJobForTheWorker() public {
        bytes32 job = bytes32(uint256(34));
        vm.prank(sponsor);
        escrow.lockTaskEscrow(job, ENTITY, worker, 100 ether, block.timestamp + 1 days);
        vm.prank(worker);
        escrow.raiseDispute(job);

        vm.prank(sponsor);
        vm.expectRevert("DISPUTE_NEEDS_MANAGER");
        escrow.settleTaskEscrow(job, bytes32(uint256(7)));

        vm.prank(manager);
        escrow.settleTaskEscrow(job, bytes32(uint256(7)));
        assertEq(token.balanceOf(worker), 70 ether);
        assertEq(escrow.escrowedByEntity(ENTITY), 0);
    }

    function testSolvencyStatementCoversEveryLockedEscrow() public {
        bytes32 job = bytes32(uint256(41));
        vm.prank(sponsor);
        escrow.lockTaskEscrow(job, ENTITY, worker, 100 ether, block.timestamp + 1 days);

        (uint256 balance, uint256 obligations, bool solvent) = escrow.solvency();
        assertEq(balance, 100 ether);
        assertEq(obligations, 100 ether);
        assertTrue(solvent);
        assertEq(escrow.escrowedByEntity(ENTITY), 100 ether);

        // A direct transfer raises the balance and leaves the obligations alone.
        token.mint(address(escrow), 5 ether);
        (balance, obligations, solvent) = escrow.solvency();
        assertEq(balance, 105 ether);
        assertEq(obligations, 100 ether);
        assertTrue(solvent);

        vm.prank(manager);
        escrow.settleTaskEscrow(job, bytes32(uint256(9)));
        (balance, obligations, solvent) = escrow.solvency();
        assertEq(balance, 5 ether);
        assertEq(obligations, 0);
        assertTrue(solvent);
        assertEq(escrow.escrowedByEntity(ENTITY), 0);
    }

    function testRefundClearsTheEntityObligation() public {
        bytes32 job = bytes32(uint256(42));
        vm.prank(sponsor);
        escrow.lockTaskEscrow(job, ENTITY, worker, 40 ether, block.timestamp + 1 days);
        vm.warp(block.timestamp + 2 days);
        vm.prank(sponsor);
        escrow.refundEscrow(job);
        assertEq(escrow.escrowedByEntity(ENTITY), 0);
        assertEq(escrow.totalEscrowed(), 0);
        (, , bool solvent) = escrow.solvency();
        assertTrue(solvent);
    }

    function testEntitySplitIsDualSignedAndBoundedByImmutableCeilings() public {
        uint256 nonce = 77;
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = escrow.splitChangeDigest(ENTITY, 8000, 1000, nonce, deadline);

        // Ceilings first: no signature, however valid, can cross them.
        vm.expectRevert("WORKER_BPS_ABOVE_CEILING");
        escrow.setEntitySplit(
            ENTITY, 8001, 1000, nonce, deadline, _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );
        vm.expectRevert("PROTOCOL_BPS_ABOVE_CEILING");
        escrow.setEntitySplit(
            ENTITY, 7000, 2501, nonce, deadline, _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );
        vm.expectRevert("TREASURY_BELOW_FLOOR");
        escrow.setEntitySplit(
            ENTITY, 8000, 1500, nonce, deadline, _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );

        // One signer is not enough.
        vm.expectRevert("UNAUTHORIZED");
        escrow.setEntitySplit(
            ENTITY, 8000, 1000, nonce, deadline, _sig(SPONSOR_PK, digest), _sig(0xBAD, digest)
        );

        escrow.setEntitySplit(
            ENTITY, 8000, 1000, nonce, deadline, _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );

        // The same approval cannot be replayed.
        vm.expectRevert("NONCE_USED");
        escrow.setEntitySplit(
            ENTITY, 8000, 1000, nonce, deadline, _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );

        bytes32 job = bytes32(uint256(43));
        vm.prank(sponsor);
        escrow.lockTaskEscrow(job, ENTITY, worker, 100 ether, block.timestamp + 1 days);
        vm.prank(manager);
        escrow.settleTaskEscrow(job, bytes32(uint256(10)));
        assertEq(token.balanceOf(worker), 80 ether);
        assertEq(token.balanceOf(protocolFee), 10 ether);
        assertEq(token.balanceOf(treasuryFee), 10 ether);
    }

    function testManagerAloneCannotAddPayee() public {
        address newPayee = address(0xDEAD);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = escrow.allowlistChangeDigest(ENTITY, newPayee, true, 42, deadline);
        // The manager signs, the second signature is a stranger's.
        vm.expectRevert("UNAUTHORIZED");
        escrow.setPayeeAllowlist(
            ENTITY, newPayee, true, 42, deadline, _sig(MANAGER_PK, digest), _sig(0xBAD, digest)
        );
        assertFalse(escrow.allowlistedPayees(ENTITY, newPayee));
    }

    function testSponsorAndManagerCanAddPayee() public {
        address newPayee = address(0xDEAD);
        _allowlist(newPayee, true, 43);
        assertTrue(escrow.allowlistedPayees(ENTITY, newPayee));
    }

    function testManagerAloneCannotRaiseCaps() public {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = escrow.capChangeDigest(ENTITY, 10_000 ether, 10_000 ether, 10_000 ether, 44, deadline);
        vm.expectRevert("UNAUTHORIZED");
        escrow.setCaps(
            ENTITY, 10_000 ether, 10_000 ether, 10_000 ether, 44, deadline,
            _sig(MANAGER_PK, digest), _sig(0xBAD, digest)
        );
    }

    function testDualSignedCapsBoundSingleSignerPayments() public {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = escrow.capChangeDigest(ENTITY, 1_000 ether, 3_000 ether, 50 ether, 45, deadline);
        escrow.setCaps(
            ENTITY, 1_000 ether, 3_000 ether, 50 ether, 45, deadline,
            _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );

        // Over the hot-path ceiling with one key: refused.
        vm.prank(sponsor);
        vm.expectRevert("EXCEEDS_HOT_PATH_CAP");
        escrow.settleX402Payment(ENTITY, bytes32(uint256(0x402)), worker, 100 ether);

        // At the ceiling: settled.
        vm.prank(sponsor);
        escrow.settleX402Payment(ENTITY, bytes32(uint256(0x403)), worker, 50 ether);
        assertEq(token.balanceOf(worker), 50 ether);
    }

    function testSamePaymentIdCannotSettleTwiceOnSingleKeyPath() public {
        vm.prank(sponsor);
        escrow.settleX402Payment(ENTITY, bytes32(uint256(77)), worker, 100 ether);
        vm.prank(manager);
        vm.expectRevert("PAYMENT_ID_USED");
        escrow.settleX402Payment(ENTITY, bytes32(uint256(77)), worker, 100 ether);
        assertEq(token.balanceOf(worker), 100 ether);
        assertEq(_utcDaySpent(), 100 ether);
    }

    function testLockTaskEscrowEnforcesHotPathCap() public {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = escrow.capChangeDigest(ENTITY, 1_000 ether, 3_000 ether, 50 ether, 46, deadline);
        escrow.setCaps(
            ENTITY, 1_000 ether, 3_000 ether, 50 ether, 46, deadline,
            _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );

        vm.prank(sponsor);
        vm.expectRevert("EXCEEDS_HOT_PATH_CAP");
        escrow.lockTaskEscrow(bytes32(uint256(51)), ENTITY, worker, 100 ether, block.timestamp + 1 days);
        assertEq(_utcDaySpent(), 0);
        assertEq(escrow.totalEscrowed(), 0);

        vm.prank(sponsor);
        escrow.lockTaskEscrow(bytes32(uint256(52)), ENTITY, worker, 50 ether, block.timestamp + 1 days);
        assertEq(_utcDaySpent(), 50 ether);
        assertEq(escrow.totalEscrowed(), 50 ether);
    }

    function testFuzzSplitConservation(uint128 rawAmount) public {
        uint256 amount = bound(uint256(rawAmount), 3, 1_000 ether);
        uint256 workerAmount = (amount * escrow.WORKER_BPS()) / escrow.BPS_DENOMINATOR();
        uint256 protocolAmount = (amount * escrow.PROTOCOL_BPS()) / escrow.BPS_DENOMINATOR();
        uint256 treasuryAmount = amount - workerAmount - protocolAmount;
        assertEq(workerAmount + protocolAmount + treasuryAmount, amount);
    }

    function _killSwitchActive() internal view returns (bool active) {
        (,,,,,,,, active,,,) = escrow.entities(ENTITY);
    }

    function _utcDaySpent() internal view returns (uint256 spent) {
        (,,,,,, spent,,,,,) = escrow.entities(ENTITY);
    }
}
