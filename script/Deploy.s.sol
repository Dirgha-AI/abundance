// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {AbundanceTreasuryEscrow} from "../contracts/AbundanceTreasuryEscrow.sol";
import {ERC8004ReputationRegistry} from "../contracts/ERC8004ReputationRegistry.sol";

/**
 * @title Deploy
 * @notice Deploys AbundanceTreasuryEscrow and, optionally, ERC8004ReputationRegistry.
 * @dev Constructor arguments come from the environment. Nothing is hardcoded except the
 *      documented QDay Aevum testnet tUSD8 address, which is only the default on chain 44005.
 *
 *      Environment:
 *        DEPLOYER_PRIVATE_KEY        (optional) key to sign with. Omit when forge is given
 *                                    --private-key / --keystore / --ledger.
 *        TUSD8_ADDRESS               tUSD8 token address. Defaults to the QDay Aevum testnet
 *                                    token on chain 44005; required on every other chain.
 *        PROTOCOL_FEE_RECIPIENT      defaults to the deployer.
 *        TREASURY_FEE_RECIPIENT      defaults to the deployer.
 *        DEPLOY_REPUTATION_REGISTRY  defaults to true.
 *        DEPLOY_ALLOW_ANY_CHAIN      defaults to false. Chains other than 44005 (QDay Aevum
 *                                    testnet) and 31337 (anvil) are refused unless true.
 *
 *      Usage:
 *        forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
 */
contract Deploy is Script {
    uint256 internal constant AEVUM_TESTNET_CHAIN_ID = 44005;
    uint256 internal constant ANVIL_CHAIN_ID = 31337;
    address internal constant AEVUM_TESTNET_TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    struct Config {
        address tusd8;
        address protocolFeeRecipient;
        address treasuryFeeRecipient;
        bool deployRegistry;
    }

    struct Deployment {
        address escrow;
        address registry;
    }

    address internal deployer;

    function run() external returns (Deployment memory deployment) {
        require(
            block.chainid == AEVUM_TESTNET_CHAIN_ID ||
                block.chainid == ANVIL_CHAIN_ID ||
                vm.envOr("DEPLOY_ALLOW_ANY_CHAIN", false),
            "UNSUPPORTED_CHAIN"
        );

        uint256 deployerPrivateKey = vm.envOr("DEPLOYER_PRIVATE_KEY", uint256(0));
        deployer = deployerPrivateKey == 0 ? msg.sender : vm.addr(deployerPrivateKey);

        Config memory config = configFromEnvironment();
        return deploy(config, deployerPrivateKey);
    }

    /// @dev Reads constructor arguments from the environment, defaulting only where the default is safe.
    function configFromEnvironment() public view returns (Config memory config) {
        config.tusd8 = vm.envOr(
            "TUSD8_ADDRESS",
            block.chainid == AEVUM_TESTNET_CHAIN_ID ? AEVUM_TESTNET_TUSD8 : address(0)
        );
        config.protocolFeeRecipient = vm.envOr("PROTOCOL_FEE_RECIPIENT", deployer);
        config.treasuryFeeRecipient = vm.envOr("TREASURY_FEE_RECIPIENT", deployer);
        config.deployRegistry = vm.envOr("DEPLOY_REPUTATION_REGISTRY", true);
    }

    /// @dev Deploys, then reads the contracts back from chain state so a wrong argument fails here.
    function deploy(Config memory config, uint256 signingKey) public returns (Deployment memory deployment) {
        require(config.tusd8 != address(0), "TUSD8_ADDRESS_REQUIRED");
        require(config.protocolFeeRecipient != address(0), "PROTOCOL_FEE_RECIPIENT_REQUIRED");
        require(config.treasuryFeeRecipient != address(0), "TREASURY_FEE_RECIPIENT_REQUIRED");

        deployer = signingKey == 0 ? msg.sender : vm.addr(signingKey);
        require(deployer != address(0), "NO_DEPLOYER");
        _logPlan(config);

        if (signingKey == 0) {
            vm.startBroadcast();
        } else {
            vm.startBroadcast(signingKey);
        }

        AbundanceTreasuryEscrow escrow =
            new AbundanceTreasuryEscrow(config.tusd8, config.protocolFeeRecipient, config.treasuryFeeRecipient);
        deployment.escrow = address(escrow);

        if (config.deployRegistry) {
            deployment.registry = address(new ERC8004ReputationRegistry());
        }

        vm.stopBroadcast();

        _verify(deployment, config);
        _logRecap(deployment);
    }

    function _verify(Deployment memory deployment, Config memory config) internal view {
        AbundanceTreasuryEscrow escrow = AbundanceTreasuryEscrow(deployment.escrow);
        require(address(escrow.tusd8()) == config.tusd8, "POST_DEPLOY_TUSD8_MISMATCH");
        require(escrow.protocolFeeRecipient() == config.protocolFeeRecipient, "POST_DEPLOY_PROTOCOL_MISMATCH");
        require(escrow.treasuryFeeRecipient() == config.treasuryFeeRecipient, "POST_DEPLOY_TREASURY_MISMATCH");
        require(
            escrow.WORKER_BPS() + escrow.PROTOCOL_BPS() + escrow.TREASURY_BPS() == escrow.BPS_DENOMINATOR(),
            "POST_DEPLOY_SPLIT_MISMATCH"
        );

        if (deployment.registry != address(0)) {
            require(ERC8004ReputationRegistry(deployment.registry).nextTokenId() == 1, "POST_DEPLOY_REGISTRY_SEED");
        }
    }

    function _logPlan(Config memory config) internal view {
        console2.log("chain id:", block.chainid);
        console2.log("deployer:", deployer);
        console2.log("tUSD8:", config.tusd8);
        console2.log("protocol fee recipient:", config.protocolFeeRecipient);
        console2.log("treasury fee recipient:", config.treasuryFeeRecipient);
        console2.log("deploy reputation registry:", config.deployRegistry);
    }

    function _logRecap(Deployment memory deployment) internal view {
        console2.log("");
        console2.log("=== deployment recap ===");
        console2.log("chain id:", block.chainid);
        console2.log("deployer:", deployer);
        console2.log("AbundanceTreasuryEscrow:", deployment.escrow);

        if (deployment.registry != address(0)) {
            console2.log("ERC8004ReputationRegistry:", deployment.registry);
        } else {
            console2.log("ERC8004ReputationRegistry: skipped (DEPLOY_REPUTATION_REGISTRY=false)");
        }

        console2.log("");
        console2.log("--- copy into .env.local ---");
        console2.log(string.concat("ABUNDANCE_ESCROW_ADDRESS=", vm.toString(deployment.escrow)));
        if (deployment.registry != address(0)) {
            console2.log(string.concat("ERC8004_REGISTRY_ADDRESS=", vm.toString(deployment.registry)));
        }
    }
}
