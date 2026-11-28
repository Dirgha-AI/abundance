// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {AbundanceTreasuryEscrow} from "../contracts/AbundanceTreasuryEscrow.sol";
import {IdentityRegistry} from "../contracts/erc8004/IdentityRegistry.sol";
import {ReputationRegistry} from "../contracts/erc8004/ReputationRegistry.sol";
import {ValidationRegistry} from "../contracts/erc8004/ValidationRegistry.sol";

/// @notice Runs the deploy script against the test EVM and checks what it actually deployed.
contract DeployScriptTest is Test {
    // Public anvil development key #0. Never funded on a real network.
    uint256 internal constant ANVIL_KEY_0 = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    address internal constant ANVIL_ADDR_0 = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;

    address internal constant TUSD8 = address(0x701E);
    address internal constant PROTOCOL_FEE = address(0xFEE1);
    address internal constant TREASURY_FEE = address(0xFEE2);
    address internal constant MANAGER = address(0xBEEF);

    bytes32 internal constant ENTITY = keccak256("deploy-script-test-entity");

    Deploy internal deployer;

    function setUp() public {
        deployer = new Deploy();
    }

    /// @dev Only this test touches the process environment: forge runs tests in parallel threads.
    function testScriptReadsConstructorArgumentsFromEnvironment() public {
        vm.setEnv("DEPLOYER_PRIVATE_KEY", vm.toString(ANVIL_KEY_0));
        vm.setEnv("TUSD8_ADDRESS", vm.toString(TUSD8));
        vm.setEnv("PROTOCOL_FEE_RECIPIENT", vm.toString(PROTOCOL_FEE));
        vm.setEnv("TREASURY_FEE_RECIPIENT", vm.toString(TREASURY_FEE));
        vm.setEnv("DEPLOY_REPUTATION_REGISTRY", "true");

        Deploy.Deployment memory deployed = deployer.run();

        assertGt(deployed.escrow.code.length, 0, "escrow not deployed");
        assertGt(deployed.registry.code.length, 0, "registry not deployed");

        AbundanceTreasuryEscrow escrow = AbundanceTreasuryEscrow(deployed.escrow);
        assertEq(address(escrow.tusd8()), TUSD8, "token from env not wired");
        assertEq(escrow.protocolFeeRecipient(), PROTOCOL_FEE, "protocol fee from env not wired");
        assertEq(escrow.treasuryFeeRecipient(), TREASURY_FEE, "treasury fee from env not wired");
        assertEq(IdentityRegistry(deployed.registry).name(), "AgentIdentity", "identity registry not wired");
        assertEq(
            ReputationRegistry(deployed.reputationRegistry).getIdentityRegistry(),
            deployed.registry,
            "reputation registry not bound to identity"
        );
        assertEq(
            ValidationRegistry(deployed.validationRegistry).getIdentityRegistry(),
            deployed.registry,
            "validation registry not bound to identity"
        );
    }

    function testDeploymentWiresConfiguredAddresses() public {
        Deploy.Deployment memory deployed = _deploy();

        assertGt(deployed.escrow.code.length, 0, "escrow not deployed");
        assertGt(deployed.registry.code.length, 0, "registry not deployed");

        AbundanceTreasuryEscrow escrow = AbundanceTreasuryEscrow(deployed.escrow);
        assertEq(address(escrow.tusd8()), TUSD8, "token not wired");
        assertEq(escrow.protocolFeeRecipient(), PROTOCOL_FEE, "protocol fee not wired");
        assertEq(escrow.treasuryFeeRecipient(), TREASURY_FEE, "treasury fee not wired");
        assertEq(
            escrow.WORKER_BPS() + escrow.PROTOCOL_BPS() + escrow.TREASURY_BPS(),
            escrow.BPS_DENOMINATOR(),
            "split no longer sums to 100%"
        );
    }

    function testDeploymentCanSkipRegistry() public {
        Deploy.Deployment memory deployed = _deploy(false);

        assertEq(deployed.registry, address(0), "registry deployed despite being disabled");
        assertGt(deployed.escrow.code.length, 0, "escrow not deployed");
    }

    function testDeployedEscrowStillRequiresBothApproversForKillSwitch() public {
        Deploy.Deployment memory deployed = _deploy();
        AbundanceTreasuryEscrow escrow = AbundanceTreasuryEscrow(deployed.escrow);

        vm.prank(ANVIL_ADDR_0);
        escrow.incorporateEntity(ENTITY, MANAGER, address(0xD00D), 1_000e6, 3_000e6);

        vm.prank(ANVIL_ADDR_0);
        escrow.setKillSwitch(ENTITY, true);
        assertFalse(_killSwitchActive(escrow), "sponsor alone activated the kill switch");

        vm.prank(MANAGER);
        escrow.setKillSwitch(ENTITY, true);
        assertTrue(_killSwitchActive(escrow), "two approvals did not activate the kill switch");
    }

    function testDeployedEscrowRejectsNonSponsorManager() public {
        Deploy.Deployment memory deployed = _deploy();
        AbundanceTreasuryEscrow escrow = AbundanceTreasuryEscrow(deployed.escrow);

        vm.prank(ANVIL_ADDR_0);
        escrow.incorporateEntity(ENTITY, MANAGER, address(0xD00D), 1_000e6, 3_000e6);

        vm.prank(address(0xBAD));
        vm.expectRevert("UNAUTHORIZED");
        escrow.setKillSwitch(ENTITY, true);
    }

    function _deploy() internal returns (Deploy.Deployment memory) {
        return _deploy(true);
    }

    function _deploy(bool withRegistry) internal returns (Deploy.Deployment memory) {
        Deploy.Config memory config = Deploy.Config({
            tusd8: TUSD8,
            protocolFeeRecipient: PROTOCOL_FEE,
            treasuryFeeRecipient: TREASURY_FEE,
            deployRegistry: withRegistry
        });
        return deployer.deploy(config, ANVIL_KEY_0);
    }

    function _killSwitchActive(AbundanceTreasuryEscrow escrow) internal view returns (bool isActive) {
        (address sponsor, address manager, , , , , , , bool active, , , ) = escrow.entities(ENTITY);
        assertEq(sponsor, ANVIL_ADDR_0, "sponsor recorded wrong");
        assertEq(manager, MANAGER, "manager recorded wrong");
        isActive = active;
    }
}
