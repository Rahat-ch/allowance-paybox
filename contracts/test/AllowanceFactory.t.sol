// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Allowance} from "../src/Allowance.sol";
import {AllowanceFactory} from "../src/AllowanceFactory.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract AllowanceFactoryTest is Test {
    MockUSDC usdc;
    AllowanceFactory factory;
    address human = makeAddr("human");
    address governed = makeAddr("governed");
    address agent = makeAddr("agent");
    address shop = makeAddr("shop");
    address weth = makeAddr("weth");
    address swapper = makeAddr("swapper");

    function setUp() public {
        usdc = new MockUSDC();
        factory = new AllowanceFactory();
        vm.deal(human, 1 ether);
    }

    function _setup(address owner) internal view returns (AllowanceFactory.Setup memory s) {
        address[] memory payees = new address[](1);
        payees[0] = shop;
        Allowance.SwapInit[] memory pools = new Allowance.SwapInit[](1);
        pools[0] = Allowance.SwapInit(weth, 3000, 60, 2.5e26);
        s = AllowanceFactory.Setup({
            owner: owner,
            agent: agent,
            agentExpiry: uint64(block.timestamp + 7 days),
            token: IERC20(address(usdc)),
            policy: Allowance.Policy({dailyCap: 100e6, autoLimit: 5e6, hardCeiling: 50e6, velocityLimit: 20}),
            payees: payees,
            swapper: swapper,
            pools: pools
        });
    }

    function test_createForInOneTx() public {
        vm.prank(human);
        Allowance a = factory.createFor{value: 0.01 ether}(_setup(human), 0, 200e6);

        assertEq(a.owner(), human);
        assertEq(a.agent(), agent);
        assertEq(usdc.balanceOf(address(a)), 200e6, "test funds minted in");
        assertEq(agent.balance, 0.01 ether, "agent got gas");
        assertTrue(a.isPayee(shop));
        assertEq(a.swapper(), swapper);
        (uint24 fee, int24 ts, uint256 floor) = a.swapPools(weth);
        assertEq(fee, 3000);
        assertEq(ts, 60);
        assertEq(floor, 2.5e26);
        assertEq(factory.allowanceOfAgent(agent), address(a));
        assertEq(factory.allowancesOf(human)[0], address(a));
    }

    function test_createForAGovernedOwner() public {
        vm.prank(human);
        Allowance a = factory.createFor(_setup(governed), 0, 10e6);
        assertEq(a.owner(), governed);
        vm.prank(human);
        vm.expectRevert(Allowance.NotOwner.selector);
        a.pause();
    }

    function test_createForPullsFunding() public {
        usdc.mint(human, 50e6);
        vm.startPrank(human);
        usdc.approve(address(factory), 50e6);
        Allowance a = factory.createFor(_setup(human), 50e6, 0);
        vm.stopPrank();
        assertEq(usdc.balanceOf(address(a)), 50e6);
        assertEq(usdc.balanceOf(human), 0);
    }

    function test_oneAllowancePerAgent() public {
        vm.prank(human);
        Allowance a = factory.createFor(_setup(human), 0, 0);
        vm.prank(human);
        vm.expectRevert(abi.encodeWithSelector(AllowanceFactory.AgentTaken.selector, agent, address(a)));
        factory.createFor(_setup(human), 0, 0);
    }

    function test_transferOwnership() public {
        vm.prank(human);
        Allowance a = factory.createFor(_setup(human), 0, 0);

        vm.prank(agent);
        vm.expectRevert(Allowance.NotOwner.selector);
        a.transferOwnership(agent);

        vm.prank(human);
        vm.expectRevert(Allowance.InvalidRequest.selector);
        a.transferOwnership(address(0));

        vm.expectEmit(true, true, false, false, address(a));
        emit Allowance.OwnershipTransferred(human, governed);
        vm.prank(human);
        a.transferOwnership(governed);
        assertEq(a.owner(), governed);

        vm.prank(human);
        vm.expectRevert(Allowance.NotOwner.selector);
        a.pause();
        vm.prank(governed);
        a.pause();
        assertTrue(a.paused());
    }
}
