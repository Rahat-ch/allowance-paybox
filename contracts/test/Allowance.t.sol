// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Allowance} from "../src/Allowance.sol";
import {AllowanceFactory} from "../src/AllowanceFactory.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract AllowanceTest is Test {
    MockUSDC usdc;
    AllowanceFactory factory;
    Allowance a;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address shop = makeAddr("shop");
    address stranger = makeAddr("stranger");

    // $20/day, auto up to $5, nothing over $15, 10 spends/hour
    Allowance.Policy policy = Allowance.Policy({dailyCap: 20e6, autoLimit: 5e6, hardCeiling: 15e6, velocityLimit: 10});

    function setUp() public {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        factory = new AllowanceFactory();
        usdc.mint(owner, 100e6);

        address[] memory payees = new address[](1);
        payees[0] = shop;
        vm.startPrank(owner);
        usdc.approve(address(factory), 50e6);
        a = factory.create(agent, uint64(block.timestamp + 7 days), usdc, policy, payees, 50e6);
        vm.stopPrank();
    }

    function _spend(bytes32 id, address payee, uint256 amount) internal returns (Allowance.Status) {
        vm.prank(agent);
        return a.spend(id, payee, amount, "");
    }

    function test_factoryFundsAndRecords() public view {
        assertEq(usdc.balanceOf(address(a)), 50e6);
        assertEq(a.owner(), owner);
        assertEq(a.agent(), agent);
        assertEq(factory.allowancesOf(owner)[0], address(a));
    }

    function test_autoSpendPaysImmediately() public {
        assertEq(uint8(_spend("r1", shop, 5e6)), uint8(Allowance.Status.Paid));
        assertEq(usdc.balanceOf(shop), 5e6);
        assertEq(a.available(), 15e6);
    }

    function test_overAutoLimitGoesPendingAndReserves() public {
        assertEq(uint8(_spend("r1", shop, 10e6)), uint8(Allowance.Status.Pending));
        assertEq(usdc.balanceOf(shop), 0);
        assertEq(a.available(), 10e6);
        assertEq(a.held(), 10e6);
        assertEq(a.openRequests().length, 1);
    }

    function test_ownerApprovePays() public {
        _spend("r1", shop, 10e6);
        vm.prank(owner);
        a.approve("r1");
        assertEq(usdc.balanceOf(shop), 10e6);
        assertEq(a.held(), 0);
        assertEq(uint8(a.getRequest("r1").status), uint8(Allowance.Status.Paid));
    }

    function test_rejectReleasesReservation() public {
        _spend("r1", shop, 10e6);
        vm.prank(owner);
        a.reject("r1");
        assertEq(a.available(), 20e6);
        assertEq(a.held(), 0);
    }

    function test_pendingExpiresAfter24h() public {
        _spend("r1", shop, 10e6);
        vm.warp(block.timestamp + 24 hours);
        assertEq(uint8(a.getRequest("r1").status), uint8(Allowance.Status.Expired));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Allowance.NotPending.selector, bytes32("r1"), Allowance.Status.Expired));
        a.approve("r1");
    }

    function test_blocksUnknownPayee() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Allowance.UnknownPayee.selector, stranger));
        a.spend("r1", stranger, 1e6, "");
    }

    function test_blocksOverHardCeiling() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Allowance.OverHardCeiling.selector, 16e6, 15e6));
        a.spend("r1", shop, 16e6, "");
    }

    function test_pendingCountsAgainstDailyCap() public {
        _spend("big", shop, 15e6); // pending, reserves 15
        _spend("s1", shop, 5e6); // paid, 20 used
        vm.prank(agent);
        vm.expectPartialRevert(Allowance.DailyCapExceeded.selector);
        a.spend("s2", shop, 1e6, "");
    }

    function test_dailyCapIsRolling() public {
        for (uint256 i; i < 4; ++i) _spend(bytes32(i + 1), shop, 5e6);
        assertEq(a.available(), 0);
        vm.warp(block.timestamp + 24 hours);
        assertEq(a.available(), 0, "still inside the 25-bucket window");
        vm.warp(block.timestamp + 1 hours);
        assertEq(a.available(), 20e6);
    }

    function test_velocityLimit() public {
        vm.prank(owner);
        a.setPolicy(Allowance.Policy({dailyCap: 20e6, autoLimit: 5e6, hardCeiling: 15e6, velocityLimit: 2}));
        _spend("a", shop, 1e6);
        _spend("b", shop, 1e6);
        vm.prank(agent);
        vm.expectPartialRevert(Allowance.VelocityExceeded.selector);
        a.spend("c", shop, 1e6, "");
    }

    function test_retryIsIdempotent() public {
        _spend("r1", shop, 5e6);
        assertEq(uint8(_spend("r1", shop, 5e6)), uint8(Allowance.Status.Paid));
        assertEq(usdc.balanceOf(shop), 5e6, "paid once");
    }

    function test_retryWithDifferentDetailsConflicts() public {
        _spend("r1", shop, 5e6);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Allowance.IdempotencyConflict.selector, bytes32("r1")));
        a.spend("r1", shop, 4e6, "");
    }

    function test_onlyAgentSpends() public {
        vm.prank(stranger);
        vm.expectRevert(Allowance.NotAgent.selector);
        a.spend("r1", shop, 1e6, "");
    }

    function test_pauseBlocksSpending() public {
        vm.prank(owner);
        a.pause();
        vm.prank(agent);
        vm.expectRevert(Allowance.IsPaused.selector);
        a.spend("r1", shop, 1e6, "");
    }

    function test_revokeCancelsOpenAndBlocksForever() public {
        _spend("r1", shop, 10e6);
        vm.startPrank(owner);
        a.revoke();
        vm.expectRevert(Allowance.IsRevoked.selector);
        a.unpause();
        vm.stopPrank();
        assertEq(uint8(a.getRequest("r1").status), uint8(Allowance.Status.Cancelled));
        assertEq(a.held(), 0);
        vm.prank(agent);
        vm.expectRevert(Allowance.IsRevoked.selector);
        a.spend("r2", shop, 1e6, "");
    }

    function test_withdrawOnlyFreeFunds() public {
        _spend("r1", shop, 10e6); // holds 10 of 50
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(Allowance.InsufficientFree.selector, 41e6, 40e6));
        a.withdraw(owner, 41e6);
        a.withdraw(owner, 40e6);
        vm.stopPrank();
        assertEq(usdc.balanceOf(owner), 90e6);
    }

    function test_autoSpendCannotUseHeldFunds() public {
        vm.startPrank(owner);
        a.setPolicy(Allowance.Policy({dailyCap: 100e6, autoLimit: 5e6, hardCeiling: 50e6, velocityLimit: 10}));
        vm.stopPrank();
        _spend("big", shop, 48e6); // pending, holds 48 of 50
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Allowance.InsufficientFree.selector, 5e6, 2e6));
        a.spend("small", shop, 5e6, "");
    }

    function test_approveRechecksAllowlist() public {
        _spend("r1", shop, 10e6);
        vm.startPrank(owner);
        a.setPayee(shop, false);
        vm.expectRevert(abi.encodeWithSelector(Allowance.UnknownPayee.selector, shop));
        a.approve("r1");
        vm.stopPrank();
    }

    function test_previewMatchesSpend() public view {
        assertEq(uint8(a.preview(shop, 5e6)), uint8(Allowance.Status.Paid));
        assertEq(uint8(a.preview(shop, 6e6)), uint8(Allowance.Status.Pending));
    }

    function test_agentExpires() public {
        vm.warp(block.timestamp + 7 days);
        vm.prank(agent);
        vm.expectPartialRevert(Allowance.AgentExpired.selector);
        a.spend("r1", shop, 1e6, "");
        vm.prank(owner);
        a.setAgent(agent, uint64(block.timestamp + 1 days));
        assertEq(uint8(_spend("r1", shop, 1e6)), uint8(Allowance.Status.Paid));
    }

    function test_setAgentReplacesKey() public {
        vm.prank(owner);
        a.setAgent(stranger, uint64(block.timestamp + 1 days));
        vm.prank(agent);
        vm.expectRevert(Allowance.NotAgent.selector);
        a.spend("r1", shop, 1e6, "");
    }

    function test_expiredPendingReleasedByNextSpend() public {
        vm.prank(owner);
        a.setPolicy(Allowance.Policy({dailyCap: 100e6, autoLimit: 5e6, hardCeiling: 50e6, velocityLimit: 10}));
        _spend("big", shop, 48e6); // holds 48 of 50
        assertEq(a.free(), 2e6);
        vm.warp(block.timestamp + 24 hours);
        assertEq(a.free(), 50e6, "view counts expired as released");
        assertEq(uint8(_spend("small", shop, 5e6)), uint8(Allowance.Status.Paid));
        assertEq(a.held(), 0);
        assertEq(a.openRequests().length, 0);
        assertEq(uint8(a.getRequest("big").status), uint8(Allowance.Status.Expired));
    }

    function test_withdrawSweepsExpired() public {
        _spend("big", shop, 10e6);
        vm.warp(block.timestamp + 24 hours);
        vm.prank(owner);
        a.withdraw(owner, 50e6);
        assertEq(usdc.balanceOf(address(a)), 0);
    }

    function test_maxOpenPending() public {
        vm.startPrank(owner);
        a.setPolicy(Allowance.Policy({dailyCap: 1000e6, autoLimit: 1e6, hardCeiling: 10e6, velocityLimit: 100}));
        usdc.mint(owner, 0);
        vm.stopPrank();
        for (uint256 i; i < 16; ++i) _spend(bytes32(i + 1), shop, 2e6);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Allowance.TooManyPending.selector, 16));
        a.spend("one-too-many", shop, 2e6, "");
        vm.prank(owner);
        a.revoke(); // bounded
    }

    function test_previewRevertsWhenFundsHeld() public {
        vm.prank(owner);
        a.setPolicy(Allowance.Policy({dailyCap: 100e6, autoLimit: 5e6, hardCeiling: 50e6, velocityLimit: 10}));
        _spend("big", shop, 48e6);
        vm.expectRevert(abi.encodeWithSelector(Allowance.InsufficientFree.selector, 5e6, 2e6));
        a.preview(shop, 5e6);
    }

    /// Fuzz: held always equals the sum of open amounts and never exceeds the balance.
    function testFuzz_heldMatchesOpen(uint96[10] memory amounts, uint8[10] memory actions) public {
        vm.prank(owner);
        a.setPolicy(Allowance.Policy({dailyCap: 1000e6, autoLimit: 2e6, hardCeiling: 15e6, velocityLimit: 100}));
        for (uint256 i; i < amounts.length; ++i) {
            uint8 act = actions[i] % 4;
            if (act == 0 || act == 1) {
                vm.prank(agent);
                try a.spend(bytes32(i + 1), shop, bound(amounts[i], 1, 15e6), "") {} catch {}
            } else if (act == 2 && a.openRequests().length > 0) {
                bytes32 id = a.openRequests()[0];
                vm.prank(owner);
                try a.approve(id) {} catch {}
            } else {
                vm.warp(block.timestamp + 6 hours);
            }
            bytes32[] memory open = a.openRequests();
            uint256 sum;
            for (uint256 j; j < open.length; ++j) sum += a.getRequest(open[j]).amount;
            assertEq(a.held(), sum, "held == sum(open)");
            assertLe(a.held(), usdc.balanceOf(address(a)), "held <= balance");
        }
    }

    function test_invalidPolicyRejected() public {
        vm.prank(owner);
        vm.expectRevert(Allowance.InvalidPolicy.selector);
        a.setPolicy(Allowance.Policy({dailyCap: 20e6, autoLimit: 16e6, hardCeiling: 15e6, velocityLimit: 1}));
    }

    /// Fuzz: whatever the Agent asks, total reserved never exceeds the Daily Cap.
    function testFuzz_capNeverExceeded(uint96[8] memory amounts) public {
        for (uint256 i; i < amounts.length; ++i) {
            uint256 amt = bound(amounts[i], 1, 15e6);
            vm.prank(agent);
            try a.spend(bytes32(i + 100), shop, amt, "") {} catch {}
            assertLe(a.usedInWindow(), 20e6);
        }
    }
}
