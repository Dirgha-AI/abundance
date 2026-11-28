// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {GnosisSafe} from "@gnosis.pm/safe-contracts/contracts/GnosisSafe.sol";
import {GnosisSafeProxyFactory} from "@gnosis.pm/safe-contracts/contracts/proxies/GnosisSafeProxyFactory.sol";
import {GnosisSafeProxy} from "@gnosis.pm/safe-contracts/contracts/proxies/GnosisSafeProxy.sol";
import {Enum} from "@gnosis.pm/safe-contracts/contracts/common/Enum.sol";
import {Roles} from "../contracts/zodiac/Roles.sol";
import {ConditionFlat, ParameterType, Operator, ExecutionOptions, Clearance} from "../contracts/zodiac/Types.sol";
import {PermissionChecker} from "../contracts/zodiac/PermissionChecker.sol";
import {AbundanceTreasuryEscrow, IERC20} from "../contracts/AbundanceTreasuryEscrow.sol";

/// @dev Minimal tUSD8 stand-in: the escrow only needs transfer/transferFrom/balanceOf.
contract RolesTestToken is IERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @dev A permitted target other than the escrow, so a successful module call
/// can be observed end to end.
contract RolesTestProbe {
    address public lastCaller;
    uint256 public total;

    function ping() external {
        lastCaller = msg.sender;
    }

    function spend(uint256 amount) external {
        lastCaller = msg.sender;
        total += amount;
    }
}

/**
 * A5.3 — the hot path runs through Zodiac Roles v2.1.1 attached to the custody
 * Safe (A5.2). The agent key is a *member* of a role, never an owner of the
 * Safe, and the role grants exactly one escrow selector plus a repeating
 * allowance. Everything outside that scope — other selectors, other targets,
 * value sends, delegatecalls, and the A1.3 setters — reverts before it reaches
 * the escrow.
 */
contract ZodiacRolesTest is Test {
    bytes32 constant ENTITY = keccak256("entity:roles-test");
    bytes32 constant ROLE = keccak256("abundance.hot-path");
    bytes32 constant DAILY_ALLOWANCE = keccak256("abundance.hot-path.daily");

    uint256 constant OWNER1_PK = 0xA11CE;
    uint256 constant OWNER2_PK = 0xB0B;
    uint256 constant OWNER3_PK = 0xCA401;
    uint256 constant AGENT_PK = 0xA9E47;
    uint256 constant SPONSOR_PK = 0x5F0A5;

    address constant SINGLETON_FACTORY = 0xce0042B868300000d44A59004Da54A005ffdcf9f;

    /// @dev Runtime code of the Zodiac singleton factory, read from Base Sepolia
    /// (0xce0042…). Roles stores condition blobs through it, so a bare chain needs
    /// the factory etched in first.
    bytes constant SINGLETON_FACTORY_CODE =
        hex"6080604052348015600f57600080fd5b506004361060285760003560e01c80634af63f0214602d575b600080fd5b60cf60048036036040811015604157600080fd5b810190602081018135640100000000811115605b57600080fd5b820183602082011115606c57600080fd5b80359060200191846001830284011164010000000083111715608d57600080fd5b91908080601f016020809104026020016040519081016040528093929190818152602001838380828437600092019190915250929550509135925060eb915050565b604080516001600160a01b039092168252519081900360200190f35b6000818351602085016000f5939250505056fea26469706673582212206b44f8a82cb6b156bfcc3dc6aadd6df4eefd204bc928a4397fd15dacf6d5320564736f6c63430006020033";

    uint256 constant HOT_PATH_CAP = 300e6;

    address owner1;
    address owner2;
    address owner3;
    address agent;
    address sponsor;
    address payee = address(0xBA4EE);

    RolesTestToken token;
    AbundanceTreasuryEscrow escrow;
    GnosisSafe safe;
    Roles roles;
    RolesTestProbe probe;

    function setUp() public {
        owner1 = vm.addr(OWNER1_PK);
        owner2 = vm.addr(OWNER2_PK);
        owner3 = vm.addr(OWNER3_PK);
        agent = vm.addr(AGENT_PK);
        sponsor = vm.addr(SPONSOR_PK);

        token = new RolesTestToken();
        escrow = new AbundanceTreasuryEscrow(address(token), address(0xFEE), address(0x7BEA5));

        // The custody Safe: 2-of-3 humans. The agent is deliberately not an owner.
        // v1.3.0 deploys a singleton plus one proxy per Safe.
        address[] memory owners = new address[](3);
        owners[0] = owner1;
        owners[1] = owner2;
        owners[2] = owner3;
        GnosisSafe singleton = new GnosisSafe();
        GnosisSafeProxyFactory factory = new GnosisSafeProxyFactory();
        bytes memory initData = abi.encodeWithSelector(
            GnosisSafe.setup.selector, owners, 2, address(0), "", address(0), address(0), 0, payable(address(0))
        );
        GnosisSafeProxy proxy = factory.createProxyWithNonce(address(singleton), initData, 0);
        safe = GnosisSafe(payable(address(proxy)));

        probe = new RolesTestProbe();

        // Roles writes condition blobs through the Zodiac singleton factory; it is
        // live on every real chain and absent on a bare test chain.
        vm.etch(SINGLETON_FACTORY, SINGLETON_FACTORY_CODE);

        // Roles v2.1.1 instance: owner, avatar and target are all the Safe — the
        // module executes through `target`, and Roles enables itself on it below.
        roles = new Roles(address(safe), address(safe), address(safe));

        vm.deal(address(safe), 10 ether);
        token.mint(address(safe), 10_000e6);
        vm.prank(address(safe));
        token.approve(address(escrow), type(uint256).max);

        // The sponsor creates the entity with the Safe as its manager agent.
        vm.prank(sponsor);
        escrow.incorporateEntity(ENTITY, address(safe), address(0xBEEF), 10_000e6, 10_000e6);

        // Roles does not enable itself; the owners do it in a 2-of-3 Safe tx.
        _safeExec(address(safe), abi.encodeCall(safe.enableModule, (address(roles))));
        assertTrue(safe.isModuleEnabled(address(roles)), "roles is a Safe module");

        // The Safe, as Roles owner, writes the role: one escrow selector and one
        // harmless probe selector, both under one repeating allowance.
        bytes32[] memory roleKeys = new bytes32[](1);
        roleKeys[0] = ROLE;
        bool[] memory memberOf = new bool[](1);
        memberOf[0] = true;
        _safeExec(address(roles), abi.encodeCall(roles.assignRoles, (agent, roleKeys, memberOf)));
        _safeExec(address(roles), abi.encodeCall(roles.scopeTarget, (ROLE, address(escrow))));
        _safeExec(address(roles), abi.encodeCall(roles.scopeTarget, (ROLE, address(probe))));
        _safeExec(
            address(roles),
            abi.encodeCall(
                roles.scopeFunction,
                (ROLE, address(escrow), escrow.settleX402Payment.selector, _settleConditions(), ExecutionOptions.None)
            )
        );
        _safeExec(
            address(roles),
            abi.encodeCall(
                roles.scopeFunction,
                (ROLE, address(probe), probe.spend.selector, _spendConditions(), ExecutionOptions.None)
            )
        );
        _safeExec(
            address(roles),
            abi.encodeCall(
                roles.setAllowance,
                (DAILY_ALLOWANCE, uint128(HOT_PATH_CAP), uint128(HOT_PATH_CAP), uint128(HOT_PATH_CAP), uint64(1 days), 0)
            )
        );
    }

    /// Calldata layout: (bytes32 entityId, bytes32 paymentId, address payee, uint256 amount).
    function _settleConditions() internal pure returns (ConditionFlat[] memory c) {
        c = new ConditionFlat[](5);
        c[0] = ConditionFlat({parent: 0, paramType: ParameterType.Calldata, operator: Operator.Matches, compValue: ""});
        c[1] = ConditionFlat({parent: 0, paramType: ParameterType.Static, operator: Operator.Pass, compValue: ""});
        c[2] = ConditionFlat({parent: 0, paramType: ParameterType.Static, operator: Operator.Pass, compValue: ""});
        c[3] = ConditionFlat({parent: 0, paramType: ParameterType.Static, operator: Operator.Pass, compValue: ""});
        c[4] = ConditionFlat({
            parent: 0,
            paramType: ParameterType.Static,
            operator: Operator.WithinAllowance,
            compValue: abi.encode(DAILY_ALLOWANCE)
        });
    }

    function _spendConditions() internal pure returns (ConditionFlat[] memory c) {
        c = new ConditionFlat[](2);
        c[0] = ConditionFlat({parent: 0, paramType: ParameterType.Calldata, operator: Operator.Matches, compValue: ""});
        c[1] = ConditionFlat({
            parent: 0,
            paramType: ParameterType.Static,
            operator: Operator.WithinAllowance,
            compValue: abi.encode(DAILY_ALLOWANCE)
        });
    }

    function _settleCalldata(uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(escrow.settleX402Payment, (ENTITY, keccak256("pay-1"), payee, amount));
    }

    // ---------------------------------------------------------------------
    // The agent is a role member, never a Safe owner.
    // ---------------------------------------------------------------------

    function test_agentIsNotASafeOwner() public {
        assertFalse(safe.isOwner(agent), "agent must not be a Safe owner");
        assertTrue(safe.isOwner(owner1));
        assertEq(safe.getThreshold(), 2);

        // A non-owner cannot drive the Safe directly, even with a signature.
        bytes memory call = abi.encodeCall(probe.ping, ());
        bytes32 hash = safe.getTransactionHash(
            address(probe), 0, call, Enum.Operation.Call, 0, 0, 0, address(0), address(0), safe.nonce()
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_PK, hash);
        vm.prank(agent);
        vm.expectRevert(bytes("GS020"));
        safe.execTransaction(
            address(probe), 0, call, Enum.Operation.Call, 0, 0, 0, address(0), payable(address(0)), abi.encodePacked(r, s, v)
        );
    }

    function test_agentCannotChangeItsOwnRole() public {
        bytes32[] memory roleKeys = new bytes32[](1);
        roleKeys[0] = ROLE;
        bool[] memory memberOf = new bool[](1);
        memberOf[0] = true;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", agent));
        roles.assignRoles(agent, roleKeys, memberOf);

        // Nor can it widen its own allowance.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", agent));
        roles.setAllowance(DAILY_ALLOWANCE, type(uint128).max, type(uint128).max, type(uint128).max, 0, 0);
    }

    // ---------------------------------------------------------------------
    // Inside the role: the call executes from the Safe.
    // ---------------------------------------------------------------------

    function test_permittedSelectorExecutesFromTheSafe() public {
        vm.prank(agent);
        roles.execTransactionWithRole(
            address(probe), 0, abi.encodeCall(probe.spend, (1)), Enum.Operation.Call, ROLE, true
        );

        assertEq(probe.lastCaller(), address(safe), "call must come from the Safe avatar");
        assertTrue(probe.lastCaller() != agent, "the agent EOA never calls directly");
        assertEq(probe.total(), 1);
    }

    function test_paymentCallIsForwardedToTheEscrowAsTheSafe() public {
        // Roles authorises the exact selector, so the call reaches the escrow and
        // the escrow is the one that refuses it: with shouldRevert=false the module
        // returns false instead of reverting, and with shouldRevert=true the only
        // revert is ModuleTransactionFailed (the inner call failed), never a
        // ConditionViolation from the role.
        vm.prank(agent);
        bool ok = roles.execTransactionWithRole(
            address(escrow), 0, _settleCalldata(100e6), Enum.Operation.Call, ROLE, false
        );
        assertFalse(ok, "the escrow refused the call it received");

        bytes memory data = _settleCalldata(100e6);
        vm.prank(agent);
        vm.expectRevert(Roles.ModuleTransactionFailed.selector);
        roles.execTransactionWithRole(address(escrow), 0, data, Enum.Operation.Call, ROLE, true);
    }

    function test_repeatingAllowanceCapsTheAgentsDailySpend() public {
        vm.startPrank(agent);
        roles.execTransactionWithRole(address(probe), 0, abi.encodeCall(probe.spend, (200e6)), Enum.Operation.Call, ROLE, true);
        roles.execTransactionWithRole(address(probe), 0, abi.encodeCall(probe.spend, (100e6)), Enum.Operation.Call, ROLE, true);

        vm.expectRevert(
            abi.encodeWithSelector(
                PermissionChecker.ConditionViolation.selector,
                PermissionChecker.Status.AllowanceExceeded,
                DAILY_ALLOWANCE
            )
        );
        roles.execTransactionWithRole(address(probe), 0, abi.encodeCall(probe.spend, (1)), Enum.Operation.Call, ROLE, true);
        vm.stopPrank();

        // One day later the allowance has refilled, so the same call passes.
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(agent);
        roles.execTransactionWithRole(
            address(probe), 0, abi.encodeCall(probe.spend, (HOT_PATH_CAP)), Enum.Operation.Call, ROLE, true
        );
        assertEq(probe.total(), 200e6 + 100e6 + HOT_PATH_CAP);
    }

    // ---------------------------------------------------------------------
    // Outside the role: everything else reverts before it reaches a target.
    // ---------------------------------------------------------------------

    function test_a13SettersAreNotInTheRole() public {
        // setCaps, the payee allowlist, the kill switch and role rotation are the
        // A1.3 setters a single key must never reach. Roles refuses the selectors.
        _expectFunctionNotAllowed(
            abi.encodeCall(escrow.setCaps, (ENTITY, 1e6, 1e6, 1e6, 1, block.timestamp + 1 days, "", "")),
            escrow.setCaps.selector
        );
        _expectFunctionNotAllowed(
            abi.encodeCall(escrow.setPayeeAllowlist, (ENTITY, address(0xBAD), true, 2, block.timestamp + 1 days, "", "")),
            escrow.setPayeeAllowlist.selector
        );
        _expectFunctionNotAllowed(abi.encodeCall(escrow.setKillSwitch, (ENTITY, true)), escrow.setKillSwitch.selector);
        _expectFunctionNotAllowed(
            abi.encodeCall(
                escrow.rotateRoles, (ENTITY, address(0xBAD), address(0xBEEF), 3, block.timestamp + 1 days, "", "")
            ),
            escrow.rotateRoles.selector
        );
    }

    function test_otherTargetsAreNotInTheRole() public {
        // The agent cannot make the Safe move tokens: the token is not scoped.
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(
                PermissionChecker.ConditionViolation.selector,
                PermissionChecker.Status.TargetAddressNotAllowed,
                bytes32(0)
            )
        );
        roles.execTransactionWithRole(
            address(token), 0, abi.encodeCall(token.transfer, (agent, 1_000e6)), Enum.Operation.Call, ROLE, true
        );
    }

    function test_otherSelectorsOnAScopedTargetAreNotInTheRole() public {
        // The probe is scoped, but only for spend(uint256).
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(
                PermissionChecker.ConditionViolation.selector,
                PermissionChecker.Status.FunctionNotAllowed,
                bytes32(bytes4(0x1892ec6e))
            )
        );
        roles.execTransactionWithRole(
            address(probe), 0, abi.encodeWithSignature("notScoped()"), Enum.Operation.Call, ROLE, true
        );
    }

    function test_delegatecallIsNotInTheRole() public {
        // ExecutionOptions.None on both scoped targets: no delegatecall, no value.
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(
                PermissionChecker.ConditionViolation.selector,
                PermissionChecker.Status.DelegateCallNotAllowed,
                bytes32(0)
            )
        );
        roles.execTransactionWithRole(
            address(probe), 0, abi.encodeCall(probe.spend, (1)), Enum.Operation.DelegateCall, ROLE, true
        );
    }

    // ---------------------------------------------------------------------

    function _expectFunctionNotAllowed(bytes memory data, bytes4 selector) internal {
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(
                PermissionChecker.ConditionViolation.selector,
                PermissionChecker.Status.FunctionNotAllowed,
                bytes32(selector)
            )
        );
        roles.execTransactionWithRole(address(escrow), 0, data, Enum.Operation.Call, ROLE, true);
    }

    function _safeExec(address to, bytes memory data) internal {
        bytes32 hash =
            safe.getTransactionHash(to, 0, data, Enum.Operation.Call, 0, 0, 0, address(0), address(0), safe.nonce());
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(OWNER1_PK, hash);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(OWNER2_PK, hash);
        bytes memory sig1 = abi.encodePacked(r1, s1, v1);
        bytes memory sig2 = abi.encodePacked(r2, s2, v2);
        bytes memory signatures = owner1 < owner2 ? bytes.concat(sig1, sig2) : bytes.concat(sig2, sig1);
        assertTrue(
            safe.execTransaction(to, 0, data, Enum.Operation.Call, 0, 0, 0, address(0), payable(address(0)), signatures),
            "safe exec failed"
        );
    }
}
