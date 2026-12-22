// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {AllowanceFactory} from "../src/AllowanceFactory.sol";

/// forge script script/Deploy.s.sol --rpc-url $BASE_RPC_URL --private-key $DEPLOYER_PRIVATE_KEY --broadcast
contract Deploy is Script {
    function run() external returns (AllowanceFactory factory) {
        vm.startBroadcast();
        factory = new AllowanceFactory();
        vm.stopBroadcast();
        console.log("AllowanceFactory", address(factory));
    }
}
