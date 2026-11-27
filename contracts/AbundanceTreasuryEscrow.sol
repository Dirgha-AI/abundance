// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/**
 * @title AbundanceTreasuryEscrow
 * @notice Programmable stablecoin escrow, 70/20/10 split settlement, and Delaware AIC
 *         policy controls for autonomous AI companies and robotics fleets on QDay Aevum.
 * @dev Target Network: QDay Aevum Testnet (Chain ID 44005)
 *      Target Stablecoin: tUSD8 (0x456569838f1d43009A91ebA4263147Afd7233483, 6 decimals)
 */

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract AbundanceTreasuryEscrow is EIP712 {
    enum EscrowStatus {
        NONE,
        LOCKED,
        VERIFIED,
        SETTLED,
        DISPUTED,
        REFUNDED
    }

    struct EntityPolicy {
        address sponsoringMember;
        address managerAgent;
        address windDownBeneficiary;
        uint256 perTxCap;
        uint256 utcDayCap;
        /// Ceiling for a payment only one control key authorised (A1.3).
        uint256 hotPathCap;
        uint256 utcDaySpent;
        uint256 lastResetDay;
        bool killSwitchActive;
        bool exists;
    }

    struct EscrowJob {
        bytes32 entityId;
        address payer;
        address worker;
        uint256 amount;
        uint256 deadline;
        bytes32 outputCommitment;
        EscrowStatus status;
    }

    struct KillSwitchApproval {
        bool pending;
        bool targetActive;
        uint64 expiresAt;
        bool sponsorApproved;
        bool managerApproved;
    }

    IERC20 public immutable tusd8;
    address public immutable protocolFeeRecipient;
    address public immutable treasuryFeeRecipient;

    uint256 public constant WORKER_BPS = 7000;   // 70%
    uint256 public constant PROTOCOL_BPS = 2000; // 20%
    uint256 public constant TREASURY_BPS = 1000; // 10%
    uint256 public constant BPS_DENOMINATOR = 10000;

    uint256 private _locked = 1;

    mapping(bytes32 => EntityPolicy) public entities;
    mapping(bytes32 => EscrowJob) public escrows;
    mapping(bytes32 => mapping(address => bool)) public allowlistedPayees;
    mapping(bytes32 => KillSwitchApproval) public killSwitchApprovals;

    event EntityIncorporated(
        bytes32 indexed entityId,
        address indexed sponsoringMember,
        address indexed managerAgent,
        uint256 perTxCap,
        uint256 utcDayCap
    );
    event KillSwitchUpdated(bytes32 indexed entityId, bool active);
    event KillSwitchApprovalRecorded(bytes32 indexed entityId, address indexed approver, bool active, uint64 expiresAt);
    event EscrowLocked(
        bytes32 indexed jobId,
        bytes32 indexed entityId,
        address indexed worker,
        uint256 amount,
        uint256 deadline
    );
    event EscrowSettled(
        bytes32 indexed jobId,
        address indexed worker,
        uint256 workerAmount,
        uint256 protocolAmount,
        uint256 treasuryAmount,
        bytes32 outputCommitment
    );
    event EscrowDisputed(bytes32 indexed jobId, address indexed triggeredBy);
    event EscrowRefunded(bytes32 indexed jobId, address indexed payer, uint256 amount);
    event DirectX402Settled(
        bytes32 indexed entityId,
        bytes32 indexed paymentId,
        address indexed payee,
        uint256 amount
    );
    event PayeeAllowlistChanged(
        bytes32 indexed entityId, address indexed payee, bool allowed, uint256 nonce
    );
    event RolesRotated(
        bytes32 indexed entityId,
        address oldManager,
        address newManager,
        address oldBeneficiary,
        address newBeneficiary,
        uint256 nonce
    );
    event CapsChanged(
        bytes32 indexed entityId,
        uint256 perTxCap,
        uint256 utcDayCap,
        uint256 hotPathCap,
        uint256 nonce
    );
    event DirectX402SettledWithApproval(
        bytes32 indexed entityId,
        bytes32 indexed paymentId,
        address indexed payee,
        uint256 amount,
        uint256 nonce
    );

    /// EIP-712 type for the sponsor + manager payment approval (A1.2).
    bytes32 public constant PAYMENT_APPROVAL_TYPEHASH = keccak256(
        "PaymentApproval(bytes32 entityId,bytes32 paymentId,address payee,uint256 amount,uint256 nonce,uint256 deadline)"
    );
    /// entityId => nonce => used. A nonce is single-use per entity, whoever relays it.
    mapping(bytes32 => mapping(uint256 => bool)) public approvalNonceUsed;

    /// EIP-712 type for a dual-signed allowlist change (A1.3).
    bytes32 public constant ALLOWLIST_CHANGE_TYPEHASH = keccak256(
        "PayeeAllowlistChange(bytes32 entityId,address payee,bool allowed,uint256 nonce,uint256 deadline)"
    );
    /// EIP-712 type for a dual-signed role rotation (A1.4).
    bytes32 public constant ROLE_ROTATION_TYPEHASH = keccak256(
        "RoleRotation(bytes32 entityId,address newManager,address newBeneficiary,uint256 nonce,uint256 deadline)"
    );
    /// EIP-712 type for a dual-signed cap change (A1.3).
    bytes32 public constant CAP_CHANGE_TYPEHASH = keccak256(
        "CapChange(bytes32 entityId,uint256 perTxCap,uint256 utcDayCap,uint256 hotPathCap,uint256 nonce,uint256 deadline)"
    );

    modifier nonReentrant() {
        require(_locked == 1, "REENTRANCY");
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier onlySponsorOrManager(bytes32 entityId) {
        EntityPolicy storage policy = entities[entityId];
        require(policy.exists, "ENTITY_NOT_FOUND");
        require(
            msg.sender == policy.sponsoringMember || msg.sender == policy.managerAgent,
            "UNAUTHORIZED"
        );
        _;
    }

    constructor(
        address _tusd8,
        address _protocolFeeRecipient,
        address _treasuryFeeRecipient
    ) EIP712("Abundance Treasury Escrow", "1") {
        require(_tusd8 != address(0), "ZERO_TOKEN");
        require(_protocolFeeRecipient != address(0), "ZERO_PROTOCOL");
        require(_treasuryFeeRecipient != address(0), "ZERO_TREASURY");
        tusd8 = IERC20(_tusd8);
        protocolFeeRecipient = _protocolFeeRecipient;
        treasuryFeeRecipient = _treasuryFeeRecipient;
    }

    function incorporateEntity(
        bytes32 entityId,
        address managerAgent,
        address windDownBeneficiary,
        uint256 perTxCap,
        uint256 utcDayCap
    ) external nonReentrant {
        require(!entities[entityId].exists, "ENTITY_EXISTS");
        require(managerAgent != address(0) && windDownBeneficiary != address(0), "ZERO_ADDRESS");
        require(managerAgent != msg.sender, "DISTINCT_APPROVERS_REQUIRED");

        entities[entityId] = EntityPolicy({
            sponsoringMember: msg.sender,
            managerAgent: managerAgent,
            windDownBeneficiary: windDownBeneficiary,
            perTxCap: perTxCap,
            utcDayCap: utcDayCap,
            // A single key may move at most the per-transaction cap until both
            // keys set an explicit hot-path ceiling with `setCaps`.
            hotPathCap: perTxCap,
            utcDaySpent: 0,
            lastResetDay: block.timestamp / 1 days,
            killSwitchActive: false,
            exists: true
        });

        emit EntityIncorporated(entityId, msg.sender, managerAgent, perTxCap, utcDayCap);
    }

    function setKillSwitch(bytes32 entityId, bool active) external nonReentrant onlySponsorOrManager(entityId) {
        EntityPolicy storage policy = entities[entityId];
        KillSwitchApproval storage approval = killSwitchApprovals[entityId];

        if (approval.pending && block.timestamp > approval.expiresAt) {
            delete killSwitchApprovals[entityId];
        }

        if (!approval.pending) {
            approval.pending = true;
            approval.targetActive = active;
            approval.expiresAt = uint64(block.timestamp + 1 days);
        } else {
            require(approval.targetActive == active, "PENDING_ACTION_MISMATCH");
        }

        if (msg.sender == policy.sponsoringMember) {
            approval.sponsorApproved = true;
        } else {
            approval.managerApproved = true;
        }

        emit KillSwitchApprovalRecorded(entityId, msg.sender, active, approval.expiresAt);
        if (approval.sponsorApproved && approval.managerApproved) {
            policy.killSwitchActive = active;
            delete killSwitchApprovals[entityId];
            emit KillSwitchUpdated(entityId, active);
        }
    }

    /**
     * @notice Change the payee allowlist, signed by the sponsor and the manager.
     * @dev A.13: the constrained party must not be able to widen its own
     *      envelope. One key alone can no longer add a payee.
     */
    function setPayeeAllowlist(
        bytes32 entityId,
        address payee,
        bool allowed,
        uint256 nonce,
        uint256 deadline,
        bytes calldata sponsorSignature,
        bytes calldata managerSignature
    ) external nonReentrant {
        EntityPolicy storage policy = entities[entityId];
        require(policy.exists, "ENTITY_NOT_FOUND");
        require(payee != address(0), "ZERO_PAYEE");
        require(block.timestamp <= deadline, "APPROVAL_EXPIRED");
        require(!approvalNonceUsed[entityId][nonce], "NONCE_USED");

        _verifyApprovalSigners(
            policy,
            allowlistChangeDigest(entityId, payee, allowed, nonce, deadline),
            sponsorSignature,
            managerSignature
        );

        approvalNonceUsed[entityId][nonce] = true;
        allowlistedPayees[entityId][payee] = allowed;
        emit PayeeAllowlistChanged(entityId, payee, allowed, nonce);
    }

    /**
     * @notice Set the per-transaction, UTC-day and hot-path caps, dual-signed.
     * @dev A cap can only be raised by both keys, so the manager cannot widen
     *      its own limit. `hotPathCap` bounds a payment authorised by one key.
     */
    function setCaps(
        bytes32 entityId,
        uint256 perTxCap,
        uint256 utcDayCap,
        uint256 hotPathCap,
        uint256 nonce,
        uint256 deadline,
        bytes calldata sponsorSignature,
        bytes calldata managerSignature
    ) external nonReentrant {
        EntityPolicy storage policy = entities[entityId];
        require(policy.exists, "ENTITY_NOT_FOUND");
        require(hotPathCap <= perTxCap, "HOT_PATH_ABOVE_PER_TX");
        require(block.timestamp <= deadline, "APPROVAL_EXPIRED");
        require(!approvalNonceUsed[entityId][nonce], "NONCE_USED");

        _verifyApprovalSigners(
            policy,
            capChangeDigest(entityId, perTxCap, utcDayCap, hotPathCap, nonce, deadline),
            sponsorSignature,
            managerSignature
        );

        approvalNonceUsed[entityId][nonce] = true;
        policy.perTxCap = perTxCap;
        policy.utcDayCap = utcDayCap;
        policy.hotPathCap = hotPathCap;
        emit CapsChanged(entityId, perTxCap, utcDayCap, hotPathCap, nonce);
    }

    function _enforcePolicyAndTrackSpend(bytes32 entityId, uint256 amount) internal {
        EntityPolicy storage policy = entities[entityId];
        require(policy.exists, "ENTITY_NOT_FOUND");
        require(!policy.killSwitchActive, "KILL_SWITCH_ACTIVE");
        require(amount > 0 && amount <= policy.perTxCap, "EXCEEDS_PER_TX_CAP");

        uint256 currentDay = block.timestamp / 1 days;
        if (currentDay > policy.lastResetDay) {
            policy.utcDaySpent = 0;
            policy.lastResetDay = currentDay;
        }
        require(policy.utcDaySpent + amount <= policy.utcDayCap, "EXCEEDS_DAILY_CAP");
        policy.utcDaySpent += amount;
    }

    function settleX402Payment(
        bytes32 entityId,
        bytes32 paymentId,
        address payee,
        uint256 amount
    ) external nonReentrant onlySponsorOrManager(entityId) {
        EntityPolicy storage policy = entities[entityId];
        require(payee != address(0), "ZERO_PAYEE");
        require(allowlistedPayees[entityId][payee], "PAYEE_NOT_ALLOWLISTED");
        _enforcePolicyAndTrackSpend(entityId, amount);
        // One key alone is limited to the hot-path ceiling (A1.3). Checked
        // after the hard caps so an over-cap payment reports the real cap, and
        // a revert here rolls back the spend recorded just above.
        require(amount <= policy.hotPathCap, "EXCEEDS_HOT_PATH_CAP");
        require(tusd8.transferFrom(msg.sender, payee, amount), "TUSD8_TRANSFER_FAILED");
        emit DirectX402Settled(entityId, paymentId, payee, amount);
    }

    /**
     * @notice The digest the sponsor and the manager each sign for an x402 payment.
     * @dev Bound to this chain (through the EIP-712 domain separator) and to this
     *      contract, so an approval cannot be replayed on another chain.
     */
    function paymentApprovalDigest(
        bytes32 entityId,
        bytes32 paymentId,
        address payee,
        uint256 amount,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    PAYMENT_APPROVAL_TYPEHASH,
                    entityId,
                    paymentId,
                    payee,
                    amount,
                    nonce,
                    deadline
                )
            )
        );
    }

    /**
     * @notice Settle an x402 payment authorised by two distinct signers: the
     *         entity's sponsoring member and its manager agent.
     * @dev The signers can submit in either order; a signature from the same
     *      key twice is refused, as is a replay of a used nonce, an expired
     *      approval, and any signature bound to another chain or contract.
     *      Policy caps, the kill switch and the payee allowlist still apply.
     */
    function settleX402PaymentWithApproval(
        bytes32 entityId,
        bytes32 paymentId,
        address payee,
        uint256 amount,
        uint256 nonce,
        uint256 deadline,
        bytes calldata sponsorSignature,
        bytes calldata managerSignature
    ) external nonReentrant {
        EntityPolicy storage policy = entities[entityId];
        require(policy.exists, "ENTITY_NOT_FOUND");
        require(block.timestamp <= deadline, "APPROVAL_EXPIRED");
        require(!approvalNonceUsed[entityId][nonce], "NONCE_USED");
        require(payee != address(0), "ZERO_PAYEE");
        require(allowlistedPayees[entityId][payee], "PAYEE_NOT_ALLOWLISTED");

        _verifyApprovalSigners(
            policy,
            paymentApprovalDigest(entityId, paymentId, payee, amount, nonce, deadline),
            sponsorSignature,
            managerSignature
        );

        approvalNonceUsed[entityId][nonce] = true;
        _enforcePolicyAndTrackSpend(entityId, amount);
        require(tusd8.transferFrom(msg.sender, payee, amount), "TUSD8_TRANSFER_FAILED");
        emit DirectX402SettledWithApproval(entityId, paymentId, payee, amount, nonce);
    }

    /// Digest the sponsor and manager sign to change the payee allowlist.
    function allowlistChangeDigest(
        bytes32 entityId,
        address payee,
        bool allowed,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(ALLOWLIST_CHANGE_TYPEHASH, entityId, payee, allowed, nonce, deadline)
            )
        );
    }

    /// Digest the sponsor and manager sign to rotate the manager and beneficiary.
    function roleRotationDigest(
        bytes32 entityId,
        address newManager,
        address newBeneficiary,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ROLE_ROTATION_TYPEHASH,
                    entityId,
                    newManager,
                    newBeneficiary,
                    nonce,
                    deadline
                )
            )
        );
    }

    /// Digest the sponsor and manager sign to change the caps.
    function capChangeDigest(
        bytes32 entityId,
        uint256 perTxCap,
        uint256 utcDayCap,
        uint256 hotPathCap,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    CAP_CHANGE_TYPEHASH,
                    entityId,
                    perTxCap,
                    utcDayCap,
                    hotPathCap,
                    nonce,
                    deadline
                )
            )
        );
    }

    /**
     * @notice Replace the manager agent and the wind-down beneficiary, signed by
     *         the current sponsor and the current manager.
     * @dev A1.4. The old manager's signature is what authorises its own
     *      replacement; once the call lands it no longer matches the policy and
     *      cannot sign again. No redeploy, no lost funds.
     */
    function rotateRoles(
        bytes32 entityId,
        address newManager,
        address newBeneficiary,
        uint256 nonce,
        uint256 deadline,
        bytes calldata sponsorSignature,
        bytes calldata managerSignature
    ) external nonReentrant {
        EntityPolicy storage policy = entities[entityId];
        require(policy.exists, "ENTITY_NOT_FOUND");
        require(newManager != address(0), "ZERO_MANAGER");
        require(newBeneficiary != address(0), "ZERO_BENEFICIARY");
        require(block.timestamp <= deadline, "APPROVAL_EXPIRED");
        require(!approvalNonceUsed[entityId][nonce], "NONCE_USED");

        _verifyApprovalSigners(
            policy,
            roleRotationDigest(entityId, newManager, newBeneficiary, nonce, deadline),
            sponsorSignature,
            managerSignature
        );

        approvalNonceUsed[entityId][nonce] = true;
        address oldManager = policy.managerAgent;
        address oldBeneficiary = policy.windDownBeneficiary;
        policy.managerAgent = newManager;
        policy.windDownBeneficiary = newBeneficiary;
        emit RolesRotated(
            entityId, oldManager, newManager, oldBeneficiary, newBeneficiary, nonce
        );
    }

    /**
     * @dev Two distinct keys, one the entity's sponsor and one its manager, in
     *      either order. Split out of the external function to keep the stack
     *      small enough for solc without --via-ir.
     */
    function _verifyApprovalSigners(
        EntityPolicy storage policy,
        bytes32 digest,
        bytes calldata sponsorSignature,
        bytes calldata managerSignature
    ) private view {
        address first = ECDSA.recover(digest, sponsorSignature);
        address second = ECDSA.recover(digest, managerSignature);
        require(first != second, "DUPLICATE_SIGNER");
        require(
            (first == policy.sponsoringMember && second == policy.managerAgent)
                || (first == policy.managerAgent && second == policy.sponsoringMember),
            "UNAUTHORIZED"
        );
    }

    function lockTaskEscrow(
        bytes32 jobId,
        bytes32 entityId,
        address worker,
        uint256 amount,
        uint256 deadline
    ) external nonReentrant onlySponsorOrManager(entityId) {
        require(escrows[jobId].status == EscrowStatus.NONE, "JOB_EXISTS");
        require(worker != address(0), "ZERO_WORKER");
        require(allowlistedPayees[entityId][worker], "PAYEE_NOT_ALLOWLISTED");
        require(deadline > block.timestamp, "INVALID_DEADLINE");

        _enforcePolicyAndTrackSpend(entityId, amount);
        require(tusd8.transferFrom(msg.sender, address(this), amount), "TUSD8_LOCK_FAILED");

        escrows[jobId] = EscrowJob({
            entityId: entityId,
            payer: msg.sender,
            worker: worker,
            amount: amount,
            deadline: deadline,
            outputCommitment: bytes32(0),
            status: EscrowStatus.LOCKED
        });

        emit EscrowLocked(jobId, entityId, worker, amount, deadline);
    }

    function settleTaskEscrow(bytes32 jobId, bytes32 outputCommitment)
        external
        nonReentrant
    {
        EscrowJob storage job = escrows[jobId];
        require(job.status == EscrowStatus.LOCKED, "NOT_LOCKED");
        EntityPolicy storage policy = entities[job.entityId];
        require(!policy.killSwitchActive, "KILL_SWITCH_ACTIVE");
        require(
            msg.sender == job.payer || msg.sender == policy.managerAgent || msg.sender == policy.sponsoringMember,
            "UNAUTHORIZED_SETTLE"
        );
        require(outputCommitment != bytes32(0), "EMPTY_COMMITMENT");

        job.outputCommitment = outputCommitment;
        job.status = EscrowStatus.SETTLED;

        uint256 workerAmount = (job.amount * WORKER_BPS) / BPS_DENOMINATOR;
        uint256 protocolAmount = (job.amount * PROTOCOL_BPS) / BPS_DENOMINATOR;
        uint256 treasuryAmount = job.amount - workerAmount - protocolAmount;

        require(tusd8.transfer(job.worker, workerAmount), "WORKER_PAY_FAILED");
        require(tusd8.transfer(protocolFeeRecipient, protocolAmount), "PROTOCOL_PAY_FAILED");
        require(tusd8.transfer(treasuryFeeRecipient, treasuryAmount), "TREASURY_PAY_FAILED");

        emit EscrowSettled(jobId, job.worker, workerAmount, protocolAmount, treasuryAmount, outputCommitment);
    }

    function raiseDispute(bytes32 jobId) external {
        EscrowJob storage job = escrows[jobId];
        require(job.status == EscrowStatus.LOCKED, "NOT_LOCKED");
        require(msg.sender == job.payer || msg.sender == job.worker, "UNAUTHORIZED");
        job.status = EscrowStatus.DISPUTED;
        emit EscrowDisputed(jobId, msg.sender);
    }

    function refundEscrow(bytes32 jobId) external nonReentrant {
        EscrowJob storage job = escrows[jobId];
        require(
            job.status == EscrowStatus.DISPUTED ||
                (job.status == EscrowStatus.LOCKED && block.timestamp >= job.deadline),
            "REFUND_NOT_ELIGIBLE"
        );
        EntityPolicy storage policy = entities[job.entityId];
        require(
            msg.sender == job.payer || msg.sender == policy.sponsoringMember,
            "UNAUTHORIZED_REFUND"
        );

        job.status = EscrowStatus.REFUNDED;
        require(tusd8.transfer(job.payer, job.amount), "REFUND_FAILED");
        emit EscrowRefunded(jobId, job.payer, job.amount);
    }
}
