// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {MinBidHook} from "../src/MinBidHook.sol";

/// @notice Deploys the shared CCA validation hook.
/// @dev Env: DEPLOYER_PRIVATE_KEY, MIN_BID_MICRO (default 1 USDC), REQUIRE_EOA_OWNER (default true).
contract DeployMinBidHook is Script {
    function run() external returns (MinBidHook hook) {
        uint128 minBid = SafeCast.toUint128(vm.envOr("MIN_BID_MICRO", uint256(1e6)));
        bool eoaOnly = vm.envOr("REQUIRE_EOA_OWNER", true);
        vm.startBroadcast(vm.envUint("DEPLOYER_PRIVATE_KEY"));
        hook = new MinBidHook(minBid, eoaOnly);
        vm.stopBroadcast();
        console2.log("MinBidHook", address(hook));
    }
}
