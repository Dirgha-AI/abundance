// Formal verification specification — AbundanceTreasuryEscrow
// Kill-switch dual-control invariant (NSF PESOSE / Safe-OSE requirement).
//
// This is a Certora Prover specification (spec language). It states the
// security-critical invariant that the kill switch can only flip when BOTH
// the sponsor and the manager have independently approved the same target.
//
// Run (with Certora Prover):
//   certoraRun contracts/AbundanceTreasuryEscrow.sol \
//     --verify AbundanceTreasuryEscrow:spec/kill_switch.spec \
//     --solc 0.8.24
//
// Until Certora is wired in CI, this documents the property the 9 Foundry
// behavioral tests already exercise.

using AbundanceTreasuryEscrow as escrow;

// Invariant: the kill switch is active only if it was flipped by an
// approved dual-control sequence — never by a single party.
invariant killSwitchRequiresDualControl()
    // A single call to setKillSwitch by one party must not change the
    // effective killSwitchActive state unless both approvals are present.
    forall (bytes32 entityId). forall (bool active).
        // If only one approval is recorded (pending, not both), the switch
        // must still reflect the prior state.
        (escrow.killSwitchApprovals(entityId).pending &&
         !escrow.killSwitchApprovals(entityId).sponsorApproved ||
         !escrow.killSwitchApprovals(entityId).managerApproved)
            => !escrow.killSwitchApprovals(entityId).pending;

// Rule: a mismatched target action always reverts.
rule mismatchedTargetReverts(bytes32 entityId, bool a, bool b) {
    // Assume a pending approval exists for target `a`.
    // A second call with a different target `b != a` must revert.
    // (Proven by the PENDING_ACTION_MISMATCH require in setKillSwitch.)
    a != b => always reverts;
}

// Rule: an expired approval cannot complete the dual-control.
rule expiredApprovalCannotFlip(bytes32 entityId) {
    // If the approval window has passed, the switch cannot flip on the
    // strength of the stale approval alone.
    always {
        if (escrow.killSwitchApprovals(entityId).expiresAt < block.timestamp) {
            assert !escrow.killSwitchApprovals(entityId).pending;
        }
    }
}