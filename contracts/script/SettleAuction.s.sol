// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {Vm} from "forge-std/Vm.sol";
import {Bid, Checkpoint, ICCA} from "../src/interfaces/ICCA.sol";

/// @notice After the auction ends: final checkpoint, sweeps, exit every bid, batch-claim per owner, report the winner.
/// @dev Exit and claim are permissionless (assets always go to bid.owner); sweeps need the trustee. Env: TRUSTEE_SEPOLIA, AUCTION.
///      Fills come from BidExited, emitted once per bid. bids(id).tokensFilled is zeroed by any claimer and is never
///      trusted for a bid someone else exited.
contract SettleAuction is Script {
    bytes32 public constant BID_EXITED = keccak256("BidExited(uint256,address,uint256,uint256)");

    error MissingExitLog(uint256 bidId);

    function run() external {
        (address winner, uint256 winnerTokens) = settle(vm.envAddress("TRUSTEE_SEPOLIA"), ICCA(vm.envAddress("AUCTION")));
        console2.log("winner", winner);
        console2.log("winnerTokens", winnerTokens);
    }

    /// @return winner Owner holding a strict majority of the supply in a graduated auction, else zero. Receives the
    ///         agent identity on Hedera (same ECDSA address).
    /// @return winnerTokens Tokens filled for `winner`.
    function settle(address trustee, ICCA auction) public returns (address winner, uint256 winnerTokens) {
        vm.startBroadcast(trustee);
        auction.checkpoint();
        bool graduated = auction.isGraduated();
        uint256 finalPrice = auction.clearingPrice();
        // A failed auction has nothing to sweep in currency; all supply returns to the trustee.
        if (graduated && auction.sweepCurrencyBlock() == 0) auction.sweepCurrency();
        if (auction.sweepUnsoldTokensBlock() == 0) auction.sweepUnsoldTokens();

        uint256 n = auction.nextBidId();
        address[] memory owners = new address[](n);
        uint256[] memory filled = new uint256[](n);
        bool[] memory unclaimed = new bool[](n);
        for (uint256 id; id < n; ++id) {
            Bid memory b = auction.bids(id);
            if (b.exitedBlock == 0) {
                // Not graduated: exitBid refunds any bid in full.
                if (!graduated || b.maxPrice > finalPrice) {
                    auction.exitBid(id);
                } else {
                    (uint64 lastFull, uint64 outbid) = hints(auction, b);
                    auction.exitPartiallyFilledBid(id, lastFull, outbid);
                }
                b = auction.bids(id);
                filled[id] = b.tokensFilled;
            } else {
                filled[id] = exitedFill(auction, id, b.exitedBlock);
            }
            owners[id] = b.owner;
            unclaimed[id] = b.tokensFilled > 0;
        }
        if (graduated) claimAll(auction, owners, unclaimed);
        vm.stopBroadcast();
        if (graduated) (winner, winnerTokens) = majorityHolder(owners, filled, auction.totalSupply());
    }

    /// @notice Tokens filled for a bid exited before this run, from its BidExited log at `exitedBlock`.
    function exitedFill(ICCA auction, uint256 id, uint64 exitedBlock) public virtual returns (uint256 tokensFilled) {
        bytes32[] memory topics = new bytes32[](2);
        topics[0] = BID_EXITED;
        topics[1] = bytes32(id);
        Vm.EthGetLogs[] memory logs = vm.eth_getLogs(exitedBlock, exitedBlock, address(auction), topics);
        if (logs.length == 0) revert MissingExitLog(id);
        (tokensFilled,) = abi.decode(logs[0].data, (uint256, uint256));
    }

    /// @notice One claimTokensBatch per owner over its unclaimed bids.
    function claimAll(ICCA auction, address[] memory owners, bool[] memory unclaimed) internal {
        for (uint256 i; i < owners.length; ++i) {
            if (!unclaimed[i]) continue;
            uint256 count;
            for (uint256 j = i; j < owners.length; ++j) {
                if (unclaimed[j] && owners[j] == owners[i]) ++count;
            }
            uint256[] memory ids = new uint256[](count);
            uint256 k;
            for (uint256 j = i; j < owners.length; ++j) {
                if (unclaimed[j] && owners[j] == owners[i]) {
                    ids[k++] = j;
                    unclaimed[j] = false;
                }
            }
            auction.claimTokensBatch(owners[i], ids);
        }
    }

    /// @notice Checkpoint hints for exitPartiallyFilledBid: last block fully below maxPrice, first block above it (0 if none).
    function hints(ICCA auction, Bid memory b) public view returns (uint64 lastFull, uint64 outbid) {
        uint64 blk = b.startBlock;
        while (true) {
            Checkpoint memory cp = auction.checkpoints(blk);
            if (cp.clearingPrice < b.maxPrice) lastFull = blk;
            else if (cp.clearingPrice > b.maxPrice) return (lastFull, blk);
            if (cp.next == type(uint64).max) return (lastFull, 0);
            blk = cp.next;
        }
    }

    /// @notice Sums fills by owner; the largest (ties to the earliest bid) wins only with more than half of `supply`.
    function majorityHolder(address[] memory owners, uint256[] memory filled, uint256 supply)
        public
        pure
        returns (address winner, uint256 best)
    {
        for (uint256 i; i < owners.length; ++i) {
            if (owners[i] == address(0)) continue;
            uint256 total;
            for (uint256 j; j < owners.length; ++j) {
                if (owners[j] == owners[i]) total += filled[j];
            }
            if (total > best) (winner, best) = (owners[i], total);
        }
        if (best * 2 <= supply) (winner, best) = (address(0), 0);
    }
}
