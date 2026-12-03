// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ICCA, IPermit2} from "../src/interfaces/ICCA.sol";

/// @notice Bids USDC into a CCA through Permit2. Env: BIDDER, AUCTION, AMOUNT_MICRO_USDC, MAX_PRICE_MICRO_USDC.
contract PlaceBid is Script {
    using SafeERC20 for IERC20;

    IPermit2 public constant PERMIT2 = IPermit2(0x000000000022D473030F116dDEE9F6B43aC78BA3);
    IERC20 public constant USDC = IERC20(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    uint256 internal constant Q96 = 2 ** 96;

    function run() external {
        uint256 id = bid(
            vm.envAddress("BIDDER"),
            ICCA(vm.envAddress("AUCTION")),
            SafeCast.toUint128(vm.envUint("AMOUNT_MICRO_USDC")),
            vm.envUint("MAX_PRICE_MICRO_USDC")
        );
        console2.log("bidId", id);
    }

    /// @param maxPriceMicroUsdc Max price per whole share in micro-USDC; snapped down to the auction tick grid.
    function bid(address bidder, ICCA auction, uint128 amount, uint256 maxPriceMicroUsdc) public returns (uint256 id) {
        uint256 tick = Q96 / 1e16;
        uint256 maxQ96 = maxPriceMicroUsdc * Q96 / 1e18;
        maxQ96 -= maxQ96 % tick;
        vm.startBroadcast(bidder);
        if (USDC.allowance(bidder, address(PERMIT2)) < amount) USDC.forceApprove(address(PERMIT2), type(uint256).max);
        // Permit2 treats expiration 0 as "this block only", so give the bid an hour.
        PERMIT2.approve(address(USDC), address(auction), uint160(amount), uint48(block.timestamp + 3600));
        id = auction.submitBid(maxQ96, amount, bidder, "");
        vm.stopBroadcast();
    }
}
