// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import "../contracts/AbundanceTreasuryEscrow.sol";

/// Concurrent-spend stress against the on-chain caps.
///
/// Every call in a Foundry test executes at the same block number and the same
/// block.timestamp, so a loop of intents is the EVM's same-block concurrency
/// model: each transaction sees the state left by the previous one, and no two
/// transactions can both read the same pre-spend state. These tests assert that
/// the per-transaction cap, the UTC-day cap, the hot-path cap, the
/// dual-signature nonce and the single-use paymentId hold under that model.

contract MockTusd8Stress is IERC20 {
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

contract ConcurrentSpendStressTest is Test {
    MockTusd8Stress internal token;
    AbundanceTreasuryEscrow internal escrow;

    uint256 internal constant SPONSOR_PK = 0xA11CE;
    uint256 internal constant MANAGER_PK = 0xB0B;
    address internal sponsor = vm.addr(SPONSOR_PK);
    address internal manager = vm.addr(MANAGER_PK);
    address internal worker = address(0xCAFE);
    address internal protocolFee = address(0xFEE1);
    address internal treasuryFee = address(0xFEE2);
    bytes32 internal constant ENTITY = bytes32(uint256(1));

    uint256 internal constant PER_TX = 1_000 ether;
    uint256 internal constant DAY_CAP = 3_000 ether;
    uint256 internal constant DEADLINE = 2_000_000_000;

    function setUp() public {
        token = new MockTusd8Stress();
        escrow = new AbundanceTreasuryEscrow(address(token), protocolFee, treasuryFee);
        vm.prank(sponsor);
        escrow.incorporateEntity(ENTITY, manager, address(0xD00D), PER_TX, DAY_CAP);
        token.mint(sponsor, 100_000 ether);
        token.mint(manager, 100_000 ether);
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

    function _setCaps(uint256 perTx, uint256 dayCap, uint256 hotPath, uint256 nonce) internal {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = escrow.capChangeDigest(ENTITY, perTx, dayCap, hotPath, nonce, deadline);
        escrow.setCaps(
            ENTITY, perTx, dayCap, hotPath, nonce, deadline,
            _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );
    }

    function _utcDaySpent() internal view returns (uint256 spent) {
        (,,,,,, spent,,,,,) = escrow.entities(ENTITY);
    }

    function _actor(uint256 i) internal view returns (address) {
        return i % 2 == 0 ? sponsor : manager;
    }

    /// 20 same-block intents above the per-transaction cap: none settles.
    function testPerTxCapHoldsAcrossConcurrentIntents() public {
        uint256 successes;
        for (uint256 i = 0; i < 20; i++) {
            vm.prank(_actor(i));
            try escrow.settleX402Payment(ENTITY, bytes32(i + 1), worker, PER_TX + 1 ether) {
                successes++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "EXCEEDS_PER_TX_CAP");
            }
        }
        assertEq(successes, 0);
        assertEq(_utcDaySpent(), 0);
        assertEq(token.balanceOf(worker), 0);
    }

    /// 20 same-block intents of 200 ether against a 3,000 ether UTC-day cap:
    /// exactly 15 settle, 5 are refused, and the day total lands on the cap.
    function testDailyCapHoldsAcrossConcurrentIntents() public {
        uint256 successes;
        uint256 refusals;
        for (uint256 i = 0; i < 20; i++) {
            vm.prank(_actor(i));
            try escrow.settleX402Payment(ENTITY, bytes32(i + 1), worker, 200 ether) {
                successes++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "EXCEEDS_DAILY_CAP");
                refusals++;
            }
        }
        assertEq(successes, 15);
        assertEq(refusals, 5);
        assertEq(_utcDaySpent(), DAY_CAP);
        assertEq(token.balanceOf(worker), DAY_CAP);
        assertLe(_utcDaySpent(), DAY_CAP);
    }

    /// With a 50 ether hot-path ceiling, single-key intents above it are all
    /// refused; 70 same-block intents at the ceiling stop at the 3,000 day cap.
    function testHotPathCapHoldsAcrossConcurrentSingleKeyIntents() public {
        _setCaps(PER_TX, DAY_CAP, 50 ether, 10);

        uint256 overHotPath;
        for (uint256 i = 0; i < 20; i++) {
            vm.prank(_actor(i));
            try escrow.settleX402Payment(ENTITY, bytes32(i + 1), worker, 100 ether) {
                overHotPath++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "EXCEEDS_HOT_PATH_CAP");
            }
        }
        assertEq(overHotPath, 0);
        assertEq(_utcDaySpent(), 0);

        uint256 successes;
        uint256 refusals;
        for (uint256 i = 0; i < 70; i++) {
            vm.prank(_actor(i));
            try escrow.settleX402Payment(ENTITY, bytes32(i + 100), worker, 50 ether) {
                successes++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "EXCEEDS_DAILY_CAP");
                refusals++;
            }
        }
        assertEq(successes, 60);
        assertEq(refusals, 10);
        assertEq(_utcDaySpent(), DAY_CAP);
        assertEq(token.balanceOf(worker), DAY_CAP);
    }

    /// One dual-signed approval (same nonce) submitted 20 times in the same
    /// block: exactly one settles, 19 revert NONCE_USED.
    function testDualSignedApprovalReplayRaceSameNonce() public {
        uint256 nonce = 7;
        uint256 amount = 100 ether;
        bytes32 digest = escrow.paymentApprovalDigest(ENTITY, bytes32(uint256(0x402)), worker, amount, nonce, DEADLINE);
        bytes memory sponsorSig = _sig(SPONSOR_PK, digest);
        bytes memory managerSig = _sig(MANAGER_PK, digest);

        uint256 successes;
        uint256 refusals;
        for (uint256 i = 0; i < 20; i++) {
            vm.prank(_actor(i));
            try escrow.settleX402PaymentWithApproval(
                ENTITY, bytes32(uint256(0x402)), worker, amount, nonce, DEADLINE, sponsorSig, managerSig
            ) {
                successes++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "NONCE_USED");
                refusals++;
            }
        }
        assertEq(successes, 1);
        assertEq(refusals, 19);
        assertEq(token.balanceOf(worker), amount);
        assertEq(_utcDaySpent(), amount);
        assertTrue(escrow.approvalNonceUsed(ENTITY, nonce));
    }

    /// 20 dual-signed approvals with distinct nonces, 200 ether each, in the
    /// same block: the UTC-day cap still stops the 16th.
    function testDualSignedApprovalsWithDistinctNoncesRespectDailyCap() public {
        uint256 successes;
        uint256 refusals;
        for (uint256 i = 0; i < 20; i++) {
            uint256 nonce = 1_000 + i;
            bytes32 digest = escrow.paymentApprovalDigest(
                ENTITY, bytes32(i + 1), worker, 200 ether, nonce, DEADLINE
            );
            vm.prank(_actor(i));
            try escrow.settleX402PaymentWithApproval(
                ENTITY, bytes32(i + 1), worker, 200 ether, nonce, DEADLINE,
                _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
            ) {
                successes++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "EXCEEDS_DAILY_CAP");
                refusals++;
            }
        }
        assertEq(successes, 15);
        assertEq(refusals, 5);
        assertEq(_utcDaySpent(), DAY_CAP);
        assertEq(token.balanceOf(worker), DAY_CAP);
    }

    /// 20 same-block escrow locks of 200 ether: 15 lock, 5 are refused, the
    /// contract stays solvent and the day total lands on the cap.
    function testEscrowLocksRespectDailyCapUnderConcurrency() public {
        uint256 successes;
        uint256 refusals;
        for (uint256 i = 0; i < 20; i++) {
            vm.prank(_actor(i));
            try escrow.lockTaskEscrow(
                bytes32(uint256(1_000 + i)), ENTITY, worker, 200 ether, block.timestamp + 1 days
            ) {
                successes++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "EXCEEDS_DAILY_CAP");
                refusals++;
            }
        }
        assertEq(successes, 15);
        assertEq(refusals, 5);
        assertEq(_utcDaySpent(), DAY_CAP);
        assertEq(escrow.totalEscrowed(), DAY_CAP);
        (uint256 balance, uint256 obligations, bool solvent) = escrow.solvency();
        assertEq(balance, DAY_CAP);
        assertEq(obligations, DAY_CAP);
        assertTrue(solvent);
    }

    /// The UTC-day bucket boundary under same-block load: 15 intents at
    /// 23:59:59 UTC fill day N; 15 intents at 00:00:01 UTC fill day N+1.
    function testUtcDayBoundaryUnderConcurrentIntents() public {
        uint256 dayStart = (block.timestamp / 1 days) * 1 days;
        vm.warp(dayStart + 23 hours + 59 minutes + 59 seconds);

        uint256 dayOne;
        for (uint256 i = 0; i < 15; i++) {
            vm.prank(_actor(i));
            try escrow.settleX402Payment(ENTITY, bytes32(i + 1), worker, 200 ether) {
                dayOne++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "EXCEEDS_DAILY_CAP");
            }
        }
        assertEq(dayOne, 15);
        assertEq(_utcDaySpent(), DAY_CAP);

        vm.warp(dayStart + 1 days + 1);
        uint256 dayTwo;
        for (uint256 i = 0; i < 15; i++) {
            vm.prank(_actor(i));
            try escrow.settleX402Payment(ENTITY, bytes32(i + 100), worker, 200 ether) {
                dayTwo++;
            } catch (bytes memory reason) {
                assertEq(_reason(reason), "EXCEEDS_DAILY_CAP");
            }
        }
        assertEq(dayTwo, 15);
        assertEq(_utcDaySpent(), DAY_CAP);
        assertEq(token.balanceOf(worker), 2 * DAY_CAP);
    }

    /// paymentId is a single-use key per entity on chain: two dual-signed
    /// approvals that share a paymentId but carry distinct nonces cannot both
    /// settle — the second reverts PAYMENT_ID_USED.
    function testSamePaymentIdWithDistinctNoncesIsRefused() public {
        bytes32 paymentId = bytes32(uint256(0x402));
        uint256 nonce = 50;
        bytes32 digest = escrow.paymentApprovalDigest(
            ENTITY, paymentId, worker, 100 ether, nonce, DEADLINE
        );
        vm.prank(sponsor);
        escrow.settleX402PaymentWithApproval(
            ENTITY, paymentId, worker, 100 ether, nonce, DEADLINE,
            _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
        );

        uint256 nextNonce = 51;
        bytes32 nextDigest = escrow.paymentApprovalDigest(
            ENTITY, paymentId, worker, 100 ether, nextNonce, DEADLINE
        );
        vm.prank(manager);
        vm.expectRevert("PAYMENT_ID_USED");
        escrow.settleX402PaymentWithApproval(
            ENTITY, paymentId, worker, 100 ether, nextNonce, DEADLINE,
            _sig(SPONSOR_PK, nextDigest), _sig(MANAGER_PK, nextDigest)
        );
        assertEq(token.balanceOf(worker), 100 ether);
        assertEq(_utcDaySpent(), 100 ether);
    }

    /// lockTaskEscrow is a single-key entry point and is bounded by hotPathCap
    /// like settleX402Payment: with a 50 ether ceiling, a 500 ether lock
    /// reverts and a 50 ether lock succeeds.
    function testLockTaskEscrowEnforcesHotPathCap() public {
        _setCaps(PER_TX, DAY_CAP, 50 ether, 11);

        vm.prank(sponsor);
        vm.expectRevert("EXCEEDS_HOT_PATH_CAP");
        escrow.settleX402Payment(ENTITY, bytes32(uint256(1)), worker, 100 ether);

        vm.prank(sponsor);
        vm.expectRevert("EXCEEDS_HOT_PATH_CAP");
        escrow.lockTaskEscrow(bytes32(uint256(2)), ENTITY, worker, 500 ether, block.timestamp + 1 days);
        assertEq(_utcDaySpent(), 0);
        assertEq(escrow.totalEscrowed(), 0);

        vm.prank(manager);
        escrow.lockTaskEscrow(bytes32(uint256(3)), ENTITY, worker, 50 ether, block.timestamp + 1 days);
        assertEq(_utcDaySpent(), 50 ether);
        assertEq(escrow.totalEscrowed(), 50 ether);
    }

    /// Fuzz: any sequence of 16 same-block intents (single-key settle, escrow
    /// lock, dual-signed settle) never pushes the day total above the cap, and
    /// the recorded day total always equals the sum of the intents that settled.
    function testFuzzIntentSequenceNeverBreachesCaps(
        uint64[16] calldata rawAmounts,
        uint8[16] calldata rawKinds
    ) public {
        uint256 settledSum;
        for (uint256 i = 0; i < 16; i++) {
            uint256 amount = bound(uint256(rawAmounts[i]), 1, 1_500 ether);
            uint8 kind = rawKinds[i] % 3;
            bool ok;
            if (kind == 0) {
                vm.prank(_actor(i));
                try escrow.settleX402Payment(ENTITY, bytes32(i + 1), worker, amount) {
                    ok = true;
                } catch (bytes memory reason) {
                    _assertCapReason(reason);
                }
            } else if (kind == 1) {
                vm.prank(_actor(i));
                try escrow.lockTaskEscrow(
                    bytes32(uint256(5_000 + i)), ENTITY, worker, amount, block.timestamp + 1 days
                ) {
                    ok = true;
                } catch (bytes memory reason) {
                    _assertCapReason(reason);
                }
            } else {
                uint256 nonce = 10_000 + i;
                bytes32 digest = escrow.paymentApprovalDigest(
                    ENTITY, bytes32(i + 1), worker, amount, nonce, DEADLINE
                );
                vm.prank(_actor(i));
                try escrow.settleX402PaymentWithApproval(
                    ENTITY, bytes32(i + 1), worker, amount, nonce, DEADLINE,
                    _sig(SPONSOR_PK, digest), _sig(MANAGER_PK, digest)
                ) {
                    ok = true;
                } catch (bytes memory reason) {
                    _assertCapReason(reason);
                }
            }
            if (ok) {
                assertLe(amount, PER_TX);
                settledSum += amount;
            }
            assertLe(_utcDaySpent(), DAY_CAP);
        }
        assertEq(_utcDaySpent(), settledSum);
        assertLe(settledSum, DAY_CAP);
    }

    function _assertCapReason(bytes memory reason) internal pure {
        string memory text = _reason(reason);
        assertTrue(
            keccak256(bytes(text)) == keccak256(bytes("EXCEEDS_PER_TX_CAP"))
                || keccak256(bytes(text)) == keccak256(bytes("EXCEEDS_DAILY_CAP")),
            string.concat("unexpected revert: ", text)
        );
    }

    function _reason(bytes memory reason) internal pure returns (string memory) {
        if (reason.length < 68) return "";
        assembly {
            reason := add(reason, 0x04)
        }
        return abi.decode(reason, (string));
    }
}
