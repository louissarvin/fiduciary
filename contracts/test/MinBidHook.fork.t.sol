// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {CreateAuction} from "../script/CreateAuction.s.sol";
import {PlaceBid} from "../script/PlaceBid.s.sol";
import {SettleAuction} from "../script/SettleAuction.s.sol";
import {MinBidHook} from "../src/MinBidHook.sol";
import {ICCA, IPermit2} from "../src/interfaces/ICCA.sol";

/// @dev A contract (e.g. a smart wallet) bidding for itself.
contract ContractBidder {
    using SafeERC20 for IERC20;

    function bid(ICCA auction, IERC20 usdc, IPermit2 permit2, uint128 amount, uint256 maxQ96) external returns (uint256) {
        usdc.forceApprove(address(permit2), amount);
        permit2.approve(address(usdc), address(auction), uint160(amount), uint48(block.timestamp + 3600));
        return auction.submitBid(maxQ96, amount, address(this), "");
    }
}

/// @notice MinBidHook wired into a real CCA from the Sepolia factory. Skipped unless SEPOLIA_RPC_URL is set.
contract MinBidHookForkTest is Test {
    IERC20 constant USDC = IERC20(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    IPermit2 constant PERMIT2 = IPermit2(0x000000000022D473030F116dDEE9F6B43aC78BA3);
    uint128 constant MIN = 1e6;
    uint64 constant DURATION = 60;
    // CCA ValidationHookLib wraps hook reverts.
    bytes4 constant HOOK_FAILED = bytes4(keccak256("ValidationHookCallFailed(bytes)"));

    CreateAuction creator;
    PlaceBid bidder;
    MinBidHook hook;
    ICCA auction;
    address trustee = makeAddr("trustee");
    address alice = makeAddr("alice");
    address mallory = makeAddr("mallory");

    function setUp() public {
        string memory rpc = vm.envOr("SEPOLIA_RPC_URL", string(""));
        vm.skip(bytes(rpc).length == 0);
        vm.createSelectFork(rpc);
        creator = new CreateAuction();
        bidder = new PlaceBid();
        hook = new MinBidHook(MIN, true);
        (, address a) = creator.deploy(trustee, "Haiku Desk", bytes32("case-hook"), 500_000, DURATION, address(hook));
        auction = ICCA(a);
        deal(address(USDC), alice, 60e6);
        deal(address(USDC), mallory, 10e6);
        vm.roll(vm.getBlockNumber() + 6);
    }

    function _hookFailed(bytes memory reason) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(HOOK_FAILED, reason);
    }

    function test_hookIsWired() public view {
        (bool ok, bytes memory ret) = address(auction).staticcall(abi.encodeWithSignature("validationHook()"));
        assertTrue(ok);
        assertEq(abi.decode(ret, (address)), address(hook));
    }

    function test_dustBidReverts() public {
        vm.expectRevert(_hookFailed(abi.encodeWithSelector(MinBidHook.BidBelowMinimum.selector, uint128(1), MIN)));
        bidder.bid(mallory, auction, 1, 600_000);
        assertEq(auction.nextBidId(), 0);
    }

    function test_normalBidSucceedsAndSettles() public {
        uint256 id = bidder.bid(alice, auction, 60e6, 800_000);
        assertEq(auction.bids(id).owner, alice);
        vm.roll(auction.endBlock() + 1);
        (address winner,) = new SettleAuction().settle(trustee, auction);
        assertEq(winner, alice);
    }

    function test_contractOwnerReverts() public {
        ContractBidder wallet = new ContractBidder();
        deal(address(USDC), address(wallet), 10e6);
        uint256 maxQ96 = creator.tickSpacing() * 6000; // 0.60 USDC per share, above the 0.50 floor
        vm.expectRevert(_hookFailed(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, address(wallet))));
        vm.prank(alice, alice);
        wallet.bid(auction, USDC, PERMIT2, 5e6, maxQ96);
    }

    function test_longZeroOwnerReverts() public {
        // A Hedera no-alias account signing for itself; on Sepolia this address has no key, on Hedera it cannot be a successor.
        address longZero = address(uint160(7314364));
        deal(address(USDC), longZero, 10e6);
        uint256 maxQ96 = creator.tickSpacing() * 6000;
        vm.startPrank(longZero, longZero);
        USDC.approve(address(PERMIT2), type(uint256).max);
        PERMIT2.approve(address(USDC), address(auction), type(uint160).max, uint48(block.timestamp + 3600));
        vm.expectRevert(_hookFailed(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, longZero)));
        auction.submitBid(maxQ96, 5e6, longZero, "");
        vm.stopPrank();
    }

    function test_relayedBidNeedsDelegatedOwner() public {
        // makeAddr("bob") already has a live 7702 delegation on Sepolia; use a fresh label.
        address bob = makeAddr("fiduciary-relayed-owner");
        assertEq(bob.code.length, 0);
        uint256 maxQ96 = creator.tickSpacing() * 6000; // 0.60 USDC per share, above the 0.50 floor
        vm.startPrank(alice, alice);
        USDC.approve(address(PERMIT2), type(uint256).max);
        PERMIT2.approve(address(USDC), address(auction), type(uint160).max, uint48(block.timestamp + 3600));
        vm.expectRevert(_hookFailed(abi.encodeWithSelector(MinBidHook.OwnerNotEOA.selector, bob)));
        auction.submitBid(maxQ96, 5e6, bob, "");
        vm.etch(bob, abi.encodePacked(hex"ef0100", address(this)));
        uint256 id = auction.submitBid(maxQ96, 5e6, bob, "");
        vm.stopPrank();
        assertEq(auction.bids(id).owner, bob);
    }
}
