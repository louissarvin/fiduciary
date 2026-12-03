// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {CreateAuction} from "../script/CreateAuction.s.sol";
import {SettleAuction} from "../script/SettleAuction.s.sol";
import {AuctionParameters} from "../src/interfaces/ICCA.sol";

contract SettleAuctionTest is Test {
    SettleAuction settler = new SettleAuction();
    CreateAuction creator = new CreateAuction();
    address a = address(0xA);
    address b = address(0xB);

    function test_majorityHolderSumsByOwner() public view {
        address[] memory owners = new address[](3);
        uint256[] memory filled = new uint256[](3);
        (owners[0], owners[1], owners[2]) = (a, b, a);
        (filled[0], filled[1], filled[2]) = (30, 45, 25);
        (address w, uint256 t) = settler.majorityHolder(owners, filled, 100);
        assertEq(w, a);
        assertEq(t, 55);
    }

    function test_pluralityOrExactHalfIsNoWinner() public view {
        address[] memory owners = new address[](2);
        uint256[] memory filled = new uint256[](2);
        (owners[0], owners[1]) = (a, b);
        (filled[0], filled[1]) = (30, 45);
        (address w,) = settler.majorityHolder(owners, filled, 100);
        assertEq(w, address(0));
        filled[1] = 50;
        (w,) = settler.majorityHolder(owners, filled, 100);
        assertEq(w, address(0));
    }

    function test_zeroOwnerNeverWins() public view {
        address[] memory owners = new address[](2);
        uint256[] memory filled = new uint256[](2);
        (owners[0], owners[1]) = (address(0), b);
        (filled[0], filled[1]) = (90, 10);
        (address w, uint256 t) = settler.majorityHolder(owners, filled, 100);
        assertEq(w, address(0));
        assertEq(t, 0);
    }

    function test_emptyBookHasNoWinner() public view {
        (address w, uint256 t) = settler.majorityHolder(new address[](0), new uint256[](0), 100);
        assertEq(w, address(0));
        assertEq(t, 0);
    }

    function test_requiredRaiseIsSupplyAtFloor() public view {
        AuctionParameters memory p = creator.params(address(this), 500_000, 60, address(0));
        // 100 shares at 0.50 USDC, less tick-snap dust.
        assertEq(p.requiredCurrencyRaised, 49_999_999);
        assertEq(p.requiredCurrencyRaised, creator.SUPPLY() * p.floorPrice / 2 ** 96);
    }
}
