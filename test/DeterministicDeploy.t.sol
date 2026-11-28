// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {AbundanceTreasuryEscrow} from "../contracts/AbundanceTreasuryEscrow.sol";
import {DeterministicDeployer} from "../contracts/DeterministicDeployer.sol";

/**
 * @notice The deterministic deploy path: one predicted address, the same on every chain.
 * @dev Forge's default test state already carries the canonical Arachnid proxy at
 *      0x4e59b44847b379578588920cA78FbF26c0B4956C (69-byte runtime), so these tests exercise the
 *      real proxy rather than a stand-in.
 */
contract DeterministicDeployTest is Test {
    uint256 internal constant BASE_CHAIN_ID = 8453;
    uint256 internal constant AEVUM_CHAIN_ID = 44005;

    address internal constant TUSD8 = address(0x701E);
    address internal constant PROTOCOL_FEE = address(0xFEE1);
    address internal constant TREASURY_FEE = address(0xFEE2);

    Deploy internal deployScript;

    function setUp() public {
        deployScript = new Deploy();
    }

    function testPredictedAddressIsTheSameOnBaseAndAevum() public {
        Deploy.Config memory config = _config();

        vm.chainId(BASE_CHAIN_ID);
        Deploy.DeterministicPlan memory onBase = deployScript.planDeterministic(config);

        vm.chainId(AEVUM_CHAIN_ID);
        Deploy.DeterministicPlan memory onAevum = deployScript.planDeterministic(config);

        assertTrue(onBase.escrow != address(0), "no escrow prediction");
        assertEq(onBase.escrow, onAevum.escrow, "escrow address depends on the chain");
        assertEq(onBase.reputation, onAevum.reputation, "reputation address depends on the chain");
        assertEq(onBase.validation, onAevum.validation, "validation address depends on the chain");
    }

    function testSaltIsTheContractNameAndVersion() public {
        assertEq(
            DeterministicDeployer.salt("AbundanceTreasuryEscrow"),
            keccak256("AbundanceTreasuryEscrow@0.1.0"),
            "salt no longer derives from name and version"
        );
        assertTrue(
            DeterministicDeployer.salt("AbundanceTreasuryEscrow")
                != DeterministicDeployer.salt("IdentityRegistry"),
            "two contracts share one salt"
        );
    }

    function testDifferentConstructorArgumentsGiveADifferentAddress() public {
        Deploy.Config memory config = _config();
        Deploy.DeterministicPlan memory first = deployScript.planDeterministic(config);

        config.tusd8 = address(0x701F);
        Deploy.DeterministicPlan memory second = deployScript.planDeterministic(config);

        assertTrue(first.escrow != second.escrow, "init code is not part of the address");
    }

    function testPredictionMatchesARealCreate2Deployment() public {
        Deploy.DeterministicPlan memory plan = deployScript.planDeterministic(_config());

        (bool ok, bytes memory returned) =
            DeterministicDeployer.PROXY.call(DeterministicDeployer.proxyCallData(plan.escrowSalt, plan.escrowInitCode));
        assertTrue(ok, "proxy call failed");

        assertEq(address(bytes20(returned)), plan.escrow, "prediction disagrees with CREATE2");
        assertGt(plan.escrow.code.length, 0, "nothing at the predicted address");
        assertEq(
            address(AbundanceTreasuryEscrow(plan.escrow).tusd8()),
            TUSD8,
            "deployed escrow does not carry the configured token"
        );
    }

    function testDeployingTwiceLeavesTheFirstDeploymentAlone() public {
        Deploy.Config memory config = _config();

        Deploy.Deployment memory first = deployScript.deployDeterministic(config, 0);
        Deploy.Deployment memory second = deployScript.deployDeterministic(config, 0);

        assertEq(first.escrow, second.escrow, "second run moved the escrow");
        assertEq(first.registry, second.registry, "second run moved the registry");
        assertEq(
            address(AbundanceTreasuryEscrow(second.escrow).tusd8()),
            TUSD8,
            "second run replaced the escrow"
        );
    }

    function testMissingProxyFailsBeforeAnyDeployment() public {
        Deploy.Config memory config = _config();
        vm.etch(DeterministicDeployer.PROXY, bytes(""));
        assertEq(DeterministicDeployer.PROXY.code.length, 0, "proxy still present on the test chain");

        vm.expectRevert(
            abi.encodeWithSelector(DeterministicDeployer.ProxyMissing.selector, DeterministicDeployer.PROXY)
        );
        deployScript.deployDeterministic(config, 0);
    }

    function _config() internal pure returns (Deploy.Config memory config) {
        config.tusd8 = TUSD8;
        config.protocolFeeRecipient = PROTOCOL_FEE;
        config.treasuryFeeRecipient = TREASURY_FEE;
        config.deployRegistry = true;
    }
}
