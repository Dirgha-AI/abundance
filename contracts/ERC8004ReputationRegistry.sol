// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/**
 * @title ERC8004ReputationRegistry
 * @notice On-chain reputation registry for autonomous agents/robots per ERC-8004.
 * @dev Each agent receives an ERC-8004 token ID with a reputation score (0-100).
 *      Abundance Bank uses this to verify payee trust before settling x402 payments
 *      and escrow jobs (min score 70 required).
 *      Target network: QDay Aevum Testnet (Chain ID 44005).
 */

interface IERC8004Reputation {
    function reputationOf(bytes32 agentId) external view returns (uint256 score, uint256 updatedAt);
    function tokenIdOf(bytes32 agentId) external view returns (uint256);
    function agentOf(uint256 tokenId) external view returns (bytes32);
    function updateReputation(bytes32 agentId, uint256 newScore) external;
}

contract ERC8004ReputationRegistry is IERC8004Reputation {
    // Reputation bounds
    uint256 public constant MIN_REPUTATION = 0;
    uint256 public constant MAX_REPUTATION = 100;
    uint256 public constant MIN_TRUST_THRESHOLD = 70;

    // Mappings
    mapping(bytes32 => uint256) public agentTokenId;   // agentId -> ERC-8004 token ID
    mapping(uint256 => bytes32) public tokenIdAgent;   // token ID -> agentId
    mapping(bytes32 => uint256) public reputationScore; // agentId -> score (0-100)
    mapping(bytes32 => uint256) public reputationUpdatedAt; // agentId -> block timestamp
    mapping(uint256 => bool) public tokenIdExists;

    uint256 public nextTokenId;

    /// @notice Registry administrator, set at deployment.
    address public admin;
    /// @notice Address allowed to change an agent's reputation (the sponsoring member or its appointed manager).
    mapping(bytes32 => address) public agentAuthority;

    event ReputationUpdated(
        bytes32 indexed agentId,
        uint256 indexed tokenId,
        uint256 oldScore,
        uint256 newScore,
        uint256 updatedAt
    );
    event AgentRegistered(bytes32 indexed agentId, uint256 indexed tokenId, uint256 initialScore);

    modifier onlySponsorOrManager(bytes32 agentId) {
        require(
            msg.sender == admin || msg.sender == agentAuthority[agentId],
            "NOT_SPONSOR_OR_MANAGER"
        );
        _;
    }

    constructor() {
        admin = msg.sender;
        nextTokenId = 1;
    }

    /**
     * @notice Appoint the address allowed to update an agent's reputation.
     * @dev Callable by the registry admin or by the agent's current authority.
     */
    function setAgentAuthority(bytes32 agentId, address newAuthority) external {
        require(agentTokenId[agentId] != 0, "AGENT_NOT_REGISTERED");
        require(newAuthority != address(0), "ZERO_AUTHORITY");
        require(
            msg.sender == admin || msg.sender == agentAuthority[agentId],
            "NOT_SPONSOR_OR_MANAGER"
        );
        agentAuthority[agentId] = newAuthority;
    }

    /**
     * @notice Register a new agent with an initial reputation score.
     * @param agentId The unique agent identifier (bytes32).
     * @param initialScore Initial reputation score (0-100).
     */
    function registerAgent(bytes32 agentId, uint256 initialScore) external {
        require(agentTokenId[agentId] == 0, "AGENT_ALREADY_REGISTERED");
        require(initialScore <= MAX_REPUTATION, "SCORE_EXCEEDS_MAX");
        require(initialScore >= MIN_REPUTATION, "SCORE_BELOW_MIN");

        // Registration is permissionless, but a self-registered agent cannot mint
        // trust for itself: only the admin may seed a score above zero. The
        // registrant becomes the agent's authority and can appoint a manager.
        uint256 seededScore = msg.sender == admin ? initialScore : 0;

        uint256 tokenId = nextTokenId++;
        agentTokenId[agentId] = tokenId;
        tokenIdAgent[tokenId] = agentId;
        reputationScore[agentId] = seededScore;
        reputationUpdatedAt[agentId] = block.timestamp;
        tokenIdExists[tokenId] = true;
        agentAuthority[agentId] = msg.sender;

        emit AgentRegistered(agentId, tokenId, seededScore);
    }

    /**
     * @notice Update an agent's reputation score.
     * @param agentId The agent identifier.
     * @param newScore New reputation score (0-100).
     */
    function updateReputation(bytes32 agentId, uint256 newScore) external onlySponsorOrManager(agentId) {
        require(agentTokenId[agentId] != 0, "AGENT_NOT_REGISTERED");
        require(newScore <= MAX_REPUTATION, "SCORE_EXCEEDS_MAX");
        require(newScore >= MIN_REPUTATION, "SCORE_BELOW_MIN");

        uint256 oldScore = reputationScore[agentId];
        reputationScore[agentId] = newScore;
        reputationUpdatedAt[agentId] = block.timestamp;

        emit ReputationUpdated(agentId, agentTokenId[agentId], oldScore, newScore, block.timestamp);
    }

    /**
     * @notice Get the reputation score for an agent.
     * @param agentId The agent identifier.
     * @return score The reputation score (0-100).
     * @return updatedAt The block timestamp when the score was last updated.
     */
    function reputationOf(bytes32 agentId) external view override returns (uint256 score, uint256 updatedAt) {
        score = reputationScore[agentId];
        updatedAt = reputationUpdatedAt[agentId];
    }

    /**
     * @notice Get the ERC-8004 token ID for an agent.
     * @param agentId The agent identifier.
     * @return The token ID, or 0 if not registered.
     */
    function tokenIdOf(bytes32 agentId) external view override returns (uint256) {
        return agentTokenId[agentId];
    }

    /**
     * @notice Get the agent identifier for an ERC-8004 token ID.
     * @param tokenId The token ID.
     * @return The agent ID, or bytes32(0) if not registered.
     */
    function agentOf(uint256 tokenId) external view override returns (bytes32) {
        require(tokenIdExists[tokenId], "TOKEN_ID_NOT_FOUND");
        return tokenIdAgent[tokenId];
    }

    /**
     * @notice Check if an agent meets the minimum trust threshold.
     * @param agentId The agent identifier.
     * @return trusted True if score >= 70.
     */
    function isTrusted(bytes32 agentId) external view returns (bool) {
        return reputationScore[agentId] >= MIN_TRUST_THRESHOLD;
    }

    /**
     * @notice Get the minimum trust threshold used by Abundance Bank.
     * @return The threshold (70).
     */
    function minTrustThreshold() external view returns (uint256) {
        return MIN_TRUST_THRESHOLD;
    }
}
