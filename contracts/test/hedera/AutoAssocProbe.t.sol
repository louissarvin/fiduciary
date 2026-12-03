// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {AutoAssocProbe, AutoAssocProbeChild} from "../../script/hedera/AutoAssocProbe.sol";

contract AutoAssocProbeTest is Test {
    function test_createsChildAtCreate2Address() public {
        AutoAssocProbe p = new AutoAssocProbe();
        address expected = vm.computeCreate2Address(bytes32(0), keccak256(type(AutoAssocProbeChild).creationCode), address(p));
        assertEq(p.child(), expected);
        assertGt(p.child().code.length, 0);
    }
}
