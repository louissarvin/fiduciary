// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {HederaTestUSD} from "../script/hedera/HederaTestUSD.sol";

contract HederaTestUSDTest is Test {
    address holder = makeAddr("holder");

    function test_mintsFixedSixDecimalSupplyToHolder() public {
        HederaTestUSD t = new HederaTestUSD(holder, 1_000_000e6);
        assertEq(t.decimals(), 6);
        assertEq(t.totalSupply(), 1_000_000e6);
        assertEq(t.balanceOf(holder), 1_000_000e6);
    }

    function test_revertsOnZeroHolder() public {
        vm.expectRevert(HederaTestUSD.ZeroHolder.selector);
        new HederaTestUSD(address(0), 1);
    }
}
