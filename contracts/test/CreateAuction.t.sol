// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {CreateAuction} from "../script/CreateAuction.s.sol";
import {AuctionParameters} from "../src/interfaces/ICCA.sol";

/// @notice Offline checks of the auction config; the fork tests prove the factory accepts it.
contract CreateAuctionTest is Test {
    CreateAuction creator = new CreateAuction();
    address trustee = makeAddr("trustee");

    function testFuzz_stepsReleaseExactlyMps(uint64 duration) public view {
        duration = uint64(bound(duration, 2, 1e7));
        bytes memory s = creator.steps(duration);
        assertEq(s.length, 16);
        uint256 mps;
        uint256 blocks;
        assembly {
            let w := mload(add(s, 32))
            mps := shr(232, w)
            blocks := and(shr(192, w), 0xffffffffff)
            let w2 := mload(add(s, 40))
            mps := add(mul(mps, blocks), shr(232, w2))
            blocks := add(blocks, and(shr(192, w2), 0xffffffffff))
        }
        assertEq(mps, 1e7);
        assertEq(blocks, duration);
    }

    function test_stepsRejectSingleBlock() public {
        vm.expectRevert(CreateAuction.DurationTooShort.selector);
        creator.steps(1);
    }

    function testFuzz_floorSnapsDownToTick(uint256 floorMicro) public view {
        floorMicro = bound(floorMicro, 0, 1e15);
        uint256 tick = creator.tickSpacing();
        AuctionParameters memory p = creator.params(trustee, floorMicro, 60, address(0));
        uint256 raw = floorMicro * 2 ** 96 / 1e18;
        assertEq(p.floorPrice % tick, 0);
        assertGe(p.floorPrice, tick);
        assertLe(p.floorPrice, raw < tick ? tick : raw);
        assertEq(p.requiredCurrencyRaised, creator.SUPPLY() * p.floorPrice / 2 ** 96);
    }

    function test_paramsRouteEverythingToTrustee() public view {
        address hook = address(0xB00C);
        AuctionParameters memory p = creator.params(trustee, 500_000, 60, hook);
        assertEq(p.currency, creator.USDC());
        assertEq(p.tokensRecipient, trustee);
        assertEq(p.fundsRecipient, trustee);
        assertEq(p.validationHook, hook);
        assertEq(p.startBlock, block.number + 5);
        assertEq(p.endBlock, p.startBlock + 60);
        assertEq(p.claimBlock, p.endBlock);
    }

    function test_deployRejectsCodelessHook() public {
        vm.expectRevert(CreateAuction.HookHasNoCode.selector);
        creator.deploy(trustee, "Haiku Desk", bytes32("case-1"), 500_000, 60, makeAddr("no-code"));
    }

    function test_deployRejectsLongName() public {
        vm.expectRevert(CreateAuction.NameTooLong.selector);
        creator.deploy(trustee, "an agent name that is over 32 bytes", bytes32("case-1"), 500_000, 60, address(0));
    }
}
