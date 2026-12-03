// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CreateAuction} from "../script/CreateAuction.s.sol";
import {PlaceBid} from "../script/PlaceBid.s.sol";
import {SettleAuction} from "../script/SettleAuction.s.sol";
import {AuctionState, Bid, ICCA, ICCALens} from "../src/interfaces/ICCA.sol";

/// @dev eth_getLogs only sees the remote chain, so fork tests read BidExited from logs recorded in this run.
contract RecordedSettle is SettleAuction {
    mapping(uint256 => uint256) internal fillOf;
    mapping(uint256 => bool) internal seen;

    function exitedFill(ICCA auction, uint256 id, uint64) public override returns (uint256) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(auction) || l.topics.length < 2 || l.topics[0] != BID_EXITED) continue;
            (uint256 tokensFilled,) = abi.decode(l.data, (uint256, uint256));
            fillOf[uint256(l.topics[1])] = tokensFilled;
            seen[uint256(l.topics[1])] = true;
        }
        if (!seen[id]) revert MissingExitLog(id);
        return fillOf[id];
    }
}

/// @notice Full CCA lifecycle against the real Sepolia factory, lens, Permit2 and Circle USDC.
/// @dev Skipped unless SEPOLIA_RPC_URL is set.
contract AuctionLifecycleForkTest is Test {
    IERC20 constant USDC = IERC20(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    ICCALens constant LENS = ICCALens(0xc3C65F5453A3674aDb693cbdA3C842545cD30f53);
    uint64 constant DURATION = 60;

    CreateAuction creator;
    PlaceBid bidder;
    SettleAuction settler;
    address trustee = makeAddr("trustee");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address mallory = makeAddr("mallory");

    function setUp() public {
        string memory rpc = vm.envOr("SEPOLIA_RPC_URL", string(""));
        vm.skip(bytes(rpc).length == 0);
        vm.createSelectFork(rpc);
        creator = new CreateAuction();
        bidder = new PlaceBid();
        settler = new SettleAuction();
        deal(address(USDC), alice, 40e6);
        deal(address(USDC), bob, 60e6);
        deal(address(USDC), mallory, 40e6);
    }

    function _create() internal returns (address shares, ICCA auction) {
        address a;
        (shares, a) = creator.deploy(trustee, "Haiku Desk", bytes32("case-1"), 500_000, DURATION, address(0));
        auction = ICCA(a);
    }

    function test_stepsSumToFullSupply() public view {
        bytes memory s = creator.steps(DURATION);
        assertEq(s.length, 16);
        uint256 mps1 = uint24(bytes3(_slice(s, 0)));
        uint256 d1 = uint40(bytes5(_slice(s, 3)));
        uint256 mps2 = uint24(bytes3(_slice(s, 8)));
        uint256 d2 = uint40(bytes5(_slice(s, 11)));
        assertEq(mps1 * d1 + mps2 * d2, 1e7);
        assertEq(d1 + d2, DURATION);
    }

    function test_getAddressMatchesCreate() public {
        bytes memory cfg = abi.encode(creator.params(trustee, 500_000, DURATION, address(0)));
        // Shares address is deterministic from the trustee nonce.
        address predictedShares = vm.computeCreateAddress(trustee, vm.getNonce(trustee));
        address predicted =
            creator.FACTORY().getAddress(predictedShares, creator.SUPPLY(), cfg, bytes32("case-1"), trustee);
        (address shares, ICCA auction) = _create();
        assertEq(shares, predictedShares);
        assertEq(address(auction), predicted);
    }

    function test_lifecycle() public {
        (address shares, ICCA auction) = _create();
        assertEq(IERC20(shares).balanceOf(address(auction)), creator.SUPPLY());

        vm.roll(vm.getBlockNumber() + 6);
        bidder.bid(alice, auction, 40e6, 600_000);
        vm.roll(vm.getBlockNumber() + 10);
        bidder.bid(bob, auction, 60e6, 800_000);

        AuctionState memory st = LENS.state(address(auction));
        assertGt(st.checkpoint.clearingPrice, 0);

        vm.roll(auction.endBlock() + 1);
        (address winner, uint256 winnerTokens) = settler.settle(trustee, auction);

        assertEq(winner, bob);
        assertGt(winnerTokens, 50e18);
        assertEq(IERC20(shares).balanceOf(bob), winnerTokens);
        // Everything sold or returned; no USDC or shares stuck in the auction beyond dust.
        uint256 raised = USDC.balanceOf(trustee);
        assertGt(raised, 0);
        assertApproxEqAbs(raised + USDC.balanceOf(alice) + USDC.balanceOf(bob), 100e6, 2);
        assertLe(IERC20(shares).balanceOf(address(auction)), 1e6);
    }

    /// @dev Audit PoC: a rival exits and claims the leader's bid first, zeroing bids(id).tokensFilled.
    function test_claimRaceCannotStealWinner() public {
        RecordedSettle recorded = new RecordedSettle();
        (address shares, ICCA auction) = _create();
        vm.roll(vm.getBlockNumber() + 6);
        deal(address(USDC), alice, 60e6);
        bidder.bid(mallory, auction, 40e6, 1_900_000);
        uint256 aliceId = bidder.bid(alice, auction, 60e6, 2_000_000);
        vm.roll(auction.endBlock() + 1);

        vm.recordLogs();
        vm.startPrank(mallory);
        auction.checkpoint();
        Bid memory b = auction.bids(aliceId);
        if (b.maxPrice > auction.clearingPrice()) {
            auction.exitBid(aliceId);
        } else {
            (uint64 lf, uint64 ob) = recorded.hints(auction, b);
            auction.exitPartiallyFilledBid(aliceId, lf, ob);
        }
        auction.claimTokens(aliceId);
        vm.stopPrank();
        assertEq(auction.bids(aliceId).tokensFilled, 0);

        (address winner, uint256 tokens) = recorded.settle(trustee, auction);
        assertEq(winner, alice);
        assertEq(tokens, IERC20(shares).balanceOf(alice));
        assertGt(IERC20(shares).balanceOf(alice), IERC20(shares).balanceOf(mallory));
    }

    /// @dev Audit PoC: one 1 USDC bid against a 50 USDC floor must not graduate or win.
    function test_dustBidFailsAndIsRefunded() public {
        (address shares, ICCA auction) = _create();
        vm.roll(vm.getBlockNumber() + 6);
        bidder.bid(mallory, auction, 1e6, 600_000);
        vm.roll(auction.endBlock() + 1);
        (address winner, uint256 tokens) = settler.settle(trustee, auction);
        assertFalse(auction.isGraduated());
        assertEq(winner, address(0));
        assertEq(tokens, 0);
        assertEq(USDC.balanceOf(mallory), 40e6);
        assertEq(USDC.balanceOf(trustee), 0);
        assertEq(IERC20(shares).balanceOf(trustee), creator.SUPPLY());
    }

    /// @dev Graduated but split: the largest holder below half of the supply gets no identity.
    function test_noMajorityNoWinner() public {
        (, ICCA auction) = _create();
        vm.roll(vm.getBlockNumber() + 6);
        bidder.bid(alice, auction, 40e6, 1_000_000);
        bidder.bid(bob, auction, 60e6, 1_000_000);
        bidder.bid(mallory, auction, 40e6, 1_000_000);
        vm.roll(auction.endBlock() + 1);
        (address winner,) = settler.settle(trustee, auction);
        assertTrue(auction.isGraduated());
        assertEq(winner, address(0));
    }

    function test_strangerCannotSweep() public {
        (, ICCA auction) = _create();
        vm.roll(vm.getBlockNumber() + 6);
        bidder.bid(alice, auction, 40e6, 600_000);
        vm.roll(auction.endBlock() + 1);
        auction.checkpoint();
        vm.prank(alice);
        vm.expectRevert();
        auction.sweepCurrency();
    }

    function test_bidAfterEndReverts() public {
        (, ICCA auction) = _create();
        vm.roll(auction.endBlock());
        vm.expectRevert();
        bidder.bid(alice, auction, 40e6, 600_000);
    }

    function _slice(bytes memory b, uint256 off) internal pure returns (bytes32 out) {
        assembly {
            out := mload(add(add(b, 32), off))
        }
    }
}
