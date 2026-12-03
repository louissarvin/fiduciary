// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {MinBidHook} from "../src/MinBidHook.sol";
import {IValidationHook} from "../src/interfaces/IValidationHook.sol";

/// @dev Bids with itself as owner while its code is still empty.
contract ConstructorBidder {
    constructor(MinBidHook hook) {
        hook.validate(1, 1e6, address(this), address(this), "");
    }
}

contract MinBidHookTest is Test {
    uint128 constant MIN = 1e6;
    MinBidHook hook = new MinBidHook(MIN, true);
    address alice = makeAddr("alice");
    address relayer = makeAddr("relayer");

    function _validate(uint128 amount, address owner) internal {
        vm.prank(relayer, owner);
        hook.validate(1, amount, owner, relayer, "");
    }

    function test_acceptsMinimumFromSigner() public {
        _validate(MIN, alice);
    }

    function testFuzz_rejectsBelowMinimum(uint128 amount) public {
        amount = uint128(bound(amount, 0, MIN - 1));
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.BidBelowMinimum.selector, amount, MIN));
        _validate(amount, alice);
    }

    function testFuzz_acceptsAtOrAboveMinimum(uint128 amount) public {
        amount = uint128(bound(amount, MIN, type(uint128).max));
        _validate(amount, alice);
    }

    function test_rejectsContractOwner() public {
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, address(hook)));
        vm.prank(relayer, alice);
        hook.validate(1, MIN, address(hook), relayer, "");
    }

    function test_rejectsCodelessNonSigner() public {
        // A plain EOA and a counterfactual contract look the same, so a relayed bid needs a designator.
        address bob = makeAddr("bob");
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, bob));
        vm.prank(relayer, alice);
        hook.validate(1, MIN, bob, relayer, "");
    }

    function test_rejectsOwnerInConstruction() public {
        vm.prank(relayer, alice);
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, vm.computeCreateAddress(relayer, 0)));
        new ConstructorBidder(hook);
    }

    function test_acceptsDelegatedEoaViaRelayer() public {
        address bob = makeAddr("bob");
        vm.etch(bob, abi.encodePacked(hex"ef0100", address(hook)));
        vm.prank(relayer, alice);
        hook.validate(1, MIN, bob, relayer, "");
    }

    function test_rejectsOtherCodeOfDesignatorLength() public {
        // EIP-3541 bars any other 0xef code, so only a 23-byte non-0xef contract can share the length.
        address bob = makeAddr("bob");
        vm.etch(bob, abi.encodePacked(hex"000000", address(hook)));
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, bob));
        vm.prank(relayer, alice);
        hook.validate(1, MIN, bob, relayer, "");
    }

    function testFuzz_relayedOwnerRejectsNonDesignatorCode(bytes memory code) public {
        // EIP-3541: the only 0xef-prefixed code on chain is a designator, covered below.
        vm.assume(code.length == 0 || code[0] != 0xef);
        address bob = makeAddr("bob");
        vm.etch(bob, code);
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, bob));
        vm.prank(relayer, alice);
        hook.validate(1, MIN, bob, relayer, "");
    }

    function testFuzz_designatorPrefixIsAccepted(address target) public {
        address bob = makeAddr("bob");
        vm.etch(bob, abi.encodePacked(hex"ef0100", target));
        vm.prank(relayer, alice);
        hook.validate(1, MIN, bob, relayer, "");
    }

    function test_rejectsLongZeroOwnerEvenAsSigner() public {
        // Hedera ED25519 account 0.0.7314364 has no EVM alias; HAPI ContractCall sets tx.origin to its long-zero form.
        address longZero = address(uint160(7314364));
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, longZero));
        vm.prank(longZero, longZero);
        hook.validate(1, MIN, longZero, longZero, "");
    }

    function testFuzz_rejectsAnyLongZeroOwner(uint64 num) public {
        address longZero = address(uint160(num));
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, longZero));
        vm.prank(longZero, longZero);
        hook.validate(1, MIN, longZero, longZero, "");
    }

    function test_smallestNonLongZeroSignerPasses() public {
        address owner = address(uint160(1) << 64);
        vm.prank(owner, owner);
        hook.validate(1, MIN, owner, owner, "");
    }

    function test_longZeroAllowedWhenEoaCheckOff() public {
        MinBidHook open = new MinBidHook(MIN, false);
        open.validate(1, MIN, address(uint160(7314364)), relayer, "");
    }

    function test_minOnlyAllowsContracts() public {
        MinBidHook open = new MinBidHook(MIN, false);
        open.validate(1, MIN, address(hook), relayer, "");
        vm.expectRevert(abi.encodeWithSelector(MinBidHook.BidBelowMinimum.selector, MIN - 1, MIN));
        open.validate(1, MIN - 1, address(hook), relayer, "");
    }

    function test_eoaOnlyAllowsAnyAmount() public {
        MinBidHook eoa = new MinBidHook(0, true);
        vm.prank(relayer, alice);
        eoa.validate(1, 1, alice, relayer, "");
    }

    function test_revertsWithNoRules() public {
        vm.expectRevert(MinBidHook.NoRules.selector);
        new MinBidHook(0, false);
    }

    function test_supportsInterface() public view {
        assertTrue(hook.supportsInterface(type(IValidationHook).interfaceId));
        assertTrue(hook.supportsInterface(type(IERC165).interfaceId));
        assertFalse(hook.supportsInterface(0xffffffff));
    }
}
