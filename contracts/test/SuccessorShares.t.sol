// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {SuccessorShares} from "../src/SuccessorShares.sol";

contract SuccessorSharesTest is Test {
    address trustee = makeAddr("trustee");

    function test_mintsFixedSupplyToTrustee() public {
        SuccessorShares s = new SuccessorShares("Haiku Desk Successor Shares", "SUCC", bytes32("case-1"), trustee, 100e18);
        assertEq(s.totalSupply(), 100e18);
        assertEq(s.balanceOf(trustee), 100e18);
        assertEq(s.trustee(), trustee);
        assertEq(s.caseId(), bytes32("case-1"));
        assertEq(s.decimals(), 18);
    }

    function test_revertsOnZeroSupply() public {
        vm.expectRevert(SuccessorShares.ZeroSupply.selector);
        new SuccessorShares("n", "s", bytes32(0), trustee, 0);
    }

    function test_revertsOnZeroTrustee() public {
        vm.expectRevert(SuccessorShares.ZeroTrustee.selector);
        new SuccessorShares("n", "s", bytes32(0), address(0), 1);
    }

    function testFuzz_supplyIsNeverMintable(uint256 supply) public {
        supply = bound(supply, 1, type(uint128).max);
        SuccessorShares s = new SuccessorShares("n", "s", bytes32(0), trustee, supply);
        (bool ok,) = address(s).call(abi.encodeWithSignature("mint(address,uint256)", trustee, 1));
        assertFalse(ok);
        assertEq(s.totalSupply(), supply);
    }
}
