// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Allowance} from "../src/Allowance.sol";
import {AllowanceFactory} from "../src/AllowanceFactory.sol";

interface IUSDC {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// Gasless flow against the real USDC contract on a Base fork:
/// the Agent wallet only ever signs; a Relayer submits and is repaid in USDC.
/// Run: forge test --match-contract AllowanceSignedFork --fork-url https://base-rpc.publicnode.com
contract AllowanceSignedForkTest is Test {
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    bytes32 constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    AllowanceFactory factory;
    uint256 agentPk = 0xA11CE;
    address agent;
    uint256 ownerPk = uint256(keccak256("allowance-test-owner"));
    address owner;
    address relayer = makeAddr("relayer");
    address shop = makeAddr("shop");

    uint256 constant FEE = 10_000; // $0.01

    function setUp() public {
        if (block.chainid != 8453) vm.skip(true);
        agent = vm.addr(agentPk);
        owner = vm.addr(ownerPk);
        factory = new AllowanceFactory();
        deal(USDC, owner, 25e6);
    }

    function _setup() internal view returns (AllowanceFactory.SignedSetup memory s) {
        s.owner = owner;
        s.agent = agent;
        s.agentExpiry = uint64(block.timestamp + 90 days);
        s.token = IERC20(USDC);
        // $20/day, $10 per payment, never pending, 10 spends/hour
        s.policy = Allowance.Policy({dailyCap: 20e6, autoLimit: 10e6, hardCeiling: 10e6, velocityLimit: 10});
        s.fee = FEE;
    }

    function _signReceive(address to, uint256 value, bytes32 nonce) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(RECEIVE_TYPEHASH, owner, to, value, 0, type(uint256).max, nonce));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", IUSDC(USDC).DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _create(uint256 value) internal returns (Allowance a) {
        AllowanceFactory.SignedSetup memory s = _setup();
        bytes memory sig = _signReceive(address(factory), value, factory.setupNonce(s));
        vm.prank(relayer);
        a = factory.createWithAuth(s, value, 0, type(uint256).max, sig);
    }

    function _signSpend(Allowance a, uint256 pk, bytes32 id, address payee, uint256 amount, string memory memo, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        bytes32 structHash =
            keccak256(abi.encode(a.SPEND_TYPEHASH(), id, payee, amount, FEE, keccak256(bytes(memo)), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", a.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _spendExpectRevert(Allowance a, bytes32 id, uint256 amount, bytes memory err) internal {
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory sig = _signSpend(a, agentPk, id, shop, amount, "coffee", deadline);
        vm.prank(relayer);
        vm.expectRevert(err);
        a.spendWithSig(id, shop, amount, FEE, "coffee", deadline, sig);
    }

    function _spend(Allowance a, bytes32 id, uint256 amount) internal returns (Allowance.Status) {
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory sig = _signSpend(a, agentPk, id, shop, amount, "coffee", deadline);
        vm.prank(relayer);
        return a.spendWithSig(id, shop, amount, FEE, "coffee", deadline, sig);
    }

    // ---------------------------------------------------------------- setup

    function test_createWithAuthFundsVaultAndPaysRelayer() public {
        Allowance a = _create(5e6);
        assertEq(a.owner(), owner);
        assertEq(a.agent(), agent);
        assertEq(IERC20(USDC).balanceOf(address(a)), 5e6 - FEE);
        assertEq(IERC20(USDC).balanceOf(relayer), FEE);
        assertEq(IERC20(USDC).balanceOf(owner), 20e6);
        assertEq(factory.allowanceOfAgent(agent), address(a));
        assertTrue(a.isPayee(a.ANY_PAYEE()));
    }

    function test_relayerCannotSwapAgent() public {
        AllowanceFactory.SignedSetup memory s = _setup();
        bytes memory sig = _signReceive(address(factory), 5e6, factory.setupNonce(s));
        s.agent = relayer; // tamper: try to hand the vault to someone else
        vm.prank(relayer);
        vm.expectRevert(); // USDC: invalid signature
        factory.createWithAuth(s, 5e6, 0, type(uint256).max, sig);
    }

    function test_relayerCannotRaiseFee() public {
        AllowanceFactory.SignedSetup memory s = _setup();
        bytes memory sig = _signReceive(address(factory), 5e6, factory.setupNonce(s));
        s.fee = 1e6; // tamper
        vm.prank(relayer);
        vm.expectRevert();
        factory.createWithAuth(s, 5e6, 0, type(uint256).max, sig);
    }

    function test_ownerMustNotBeAgent() public {
        AllowanceFactory.SignedSetup memory s = _setup();
        s.agent = owner;
        bytes memory sig = _signReceive(address(factory), 5e6, factory.setupNonce(s));
        vm.expectRevert(AllowanceFactory.OwnerIsAgent.selector);
        factory.createWithAuth(s, 5e6, 0, type(uint256).max, sig);
    }

    // ---------------------------------------------------------------- spend

    function test_spendWithSigPaysPayeeAndRelayer() public {
        Allowance a = _create(15e6);
        uint256 relayerBefore = IERC20(USDC).balanceOf(relayer);
        assertEq(uint256(_spend(a, bytes32(uint256(1)), 3e6)), uint256(Allowance.Status.Paid));
        assertEq(IERC20(USDC).balanceOf(shop), 3e6);
        assertEq(IERC20(USDC).balanceOf(relayer) - relayerBefore, FEE);
        assertEq(a.usedInWindow(), 3e6 + FEE); // fee counts toward the Daily Cap
    }

    function test_replayPaysNothing() public {
        Allowance a = _create(15e6);
        _spend(a, bytes32(uint256(1)), 3e6);
        _spend(a, bytes32(uint256(1)), 3e6);
        assertEq(IERC20(USDC).balanceOf(shop), 3e6);
    }

    function test_wrongSignerRejected() public {
        Allowance a = _create(15e6);
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory sig = _signSpend(a, 0xBAD, bytes32(uint256(1)), shop, 3e6, "coffee", deadline);
        vm.expectRevert(Allowance.BadSignature.selector);
        a.spendWithSig(bytes32(uint256(1)), shop, 3e6, FEE, "coffee", deadline, sig);
    }

    function test_tamperedAmountRejected() public {
        Allowance a = _create(15e6);
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory sig = _signSpend(a, agentPk, bytes32(uint256(1)), shop, 3e6, "coffee", deadline);
        vm.expectRevert(Allowance.BadSignature.selector);
        a.spendWithSig(bytes32(uint256(1)), shop, 9e6, FEE, "coffee", deadline, sig);
    }

    function test_expiredSignatureRejected() public {
        Allowance a = _create(15e6);
        uint256 deadline = block.timestamp + 10 minutes;
        bytes memory sig = _signSpend(a, agentPk, bytes32(uint256(1)), shop, 3e6, "coffee", deadline);
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(Allowance.SignatureExpired.selector, deadline));
        a.spendWithSig(bytes32(uint256(1)), shop, 3e6, FEE, "coffee", deadline, sig);
    }

    function test_overCeilingBlocked() public {
        Allowance a = _create(15e6);
        _spendExpectRevert(
            a, bytes32(uint256(1)), 12e6, abi.encodeWithSelector(Allowance.OverHardCeiling.selector, 12e6 + FEE, 10e6)
        );
    }

    function test_dailyCapBlocksWithRetryTime() public {
        Allowance a = _create(20e6);
        _spend(a, bytes32(uint256(1)), 9e6);
        _spend(a, bytes32(uint256(2)), 9e6);
        // 18.02 used; 3 + fee would pass 20
        uint256 hour = block.timestamp / 1 hours;
        _spendExpectRevert(
            a,
            bytes32(uint256(3)),
            3e6,
            abi.encodeWithSelector(Allowance.DailyCapExceeded.selector, 18e6 + 2 * FEE, 20e6, (hour + 25) * 1 hours)
        );
    }

    function test_agentCannotCallOwnerFunctions() public {
        Allowance a = _create(15e6);
        vm.startPrank(agent);
        vm.expectRevert(Allowance.NotOwner.selector);
        a.withdraw(agent, 1e6);
        vm.expectRevert(Allowance.NotOwner.selector);
        a.setPolicy(Allowance.Policy({dailyCap: 1000e6, autoLimit: 1000e6, hardCeiling: 1000e6, velocityLimit: 100}));
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- top-up

    function test_topUpWithAuth() public {
        Allowance a = _create(5e6);
        bytes32 salt = keccak256("topup-1");
        bytes memory sig = _signReceive(address(a), 4e6, keccak256(abi.encode(address(a), FEE, salt)));
        uint256 before = IERC20(USDC).balanceOf(address(a));
        vm.prank(relayer);
        a.topUpWithAuth(owner, 4e6, FEE, 0, type(uint256).max, salt, sig);
        assertEq(IERC20(USDC).balanceOf(address(a)) - before, 4e6 - FEE);
    }
}
