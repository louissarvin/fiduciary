// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {SuccessorShares} from "../src/SuccessorShares.sol";
import {AuctionParameters, ICCA, ICCAFactory} from "../src/interfaces/ICCA.sol";

/// @notice Deploys a case's SuccessorShares and lists the full supply in a Uniswap CCA on Sepolia.
/// @dev Env: TRUSTEE_SEPOLIA, AGENT_NAME, CASE_ID, FLOOR_MICRO_USDC, DURATION_BLOCKS (default 300),
///      VALIDATION_HOOK (default none; see DeployMinBidHook).
contract CreateAuction is Script {
    using SafeERC20 for IERC20;

    ICCAFactory public constant FACTORY = ICCAFactory(0x000000001F26a0044BaA66024e7b6599c61963F8);
    address public constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    uint256 public constant SUPPLY = 100e18;
    uint256 public constant MAX_NAME_BYTES = 32;
    // 0.0001 USDC per whole share; 2**96 kept in a variable because a rational literal does not compile.
    uint256 internal constant Q96 = 2 ** 96;
    // CCA ConstantsLib.MPS: a schedule must release exactly this many milli-bips.
    uint256 internal constant MPS = 1e7;

    error NameTooLong();
    error DurationTooShort();
    // A codeless hook would make every submitBid revert.
    error HookHasNoCode();

    function run() external {
        (address shares, address auction) = deploy(
            vm.envAddress("TRUSTEE_SEPOLIA"),
            vm.envString("AGENT_NAME"),
            vm.envBytes32("CASE_ID"),
            vm.envUint("FLOOR_MICRO_USDC"),
            SafeCast.toUint64(vm.envOr("DURATION_BLOCKS", uint256(300))),
            vm.envOr("VALIDATION_HOOK", address(0))
        );
        console2.log("shares", shares);
        console2.log("auction", auction);
    }

    /// @notice Deploy shares, create the auction, fund it and arm it. All txs are sent by `trustee`.
    /// @param hook IValidationHook called on every bid; address(0) for none.
    function deploy(
        address trustee,
        string memory agent,
        bytes32 caseId,
        uint256 floorMicroUsdc,
        uint64 duration,
        address hook
    ) public returns (address shares, address auction) {
        if (hook != address(0) && hook.code.length == 0) revert HookHasNoCode();
        if (bytes(agent).length > MAX_NAME_BYTES) revert NameTooLong();
        // Broadcast inside deploy so fork tests and real runs share one sender.
        vm.startBroadcast(trustee);
        shares = address(new SuccessorShares(string.concat(agent, " Successor Shares"), "SUCC", caseId, trustee, SUPPLY));
        auction = FACTORY.create(shares, SUPPLY, abi.encode(params(trustee, floorMicroUsdc, duration, hook)), caseId);
        IERC20(shares).safeTransfer(auction, SUPPLY);
        ICCA(auction).onTokensReceived();
        vm.stopBroadcast();
    }

    /// @notice Auction config: USDC currency, trustee receives funds and leftovers, flat release over `duration` blocks.
    function params(address trustee, uint256 floorMicroUsdc, uint64 duration, address hook)
        public
        view
        returns (AuctionParameters memory p)
    {
        uint256 tick = tickSpacing();
        uint256 floorQ96 = floorMicroUsdc * Q96 / 1e18;
        floorQ96 -= floorQ96 % tick; // TickPriceNotAtBoundary otherwise
        if (floorQ96 < tick) floorQ96 = tick; // FloorPriceIsZero otherwise
        // +5 so create, transfer and onTokensReceived land before the first bid block.
        uint64 start = uint64(block.number + 5);
        p = AuctionParameters({
            currency: USDC,
            tokensRecipient: trustee,
            fundsRecipient: trustee,
            startBlock: start,
            endBlock: start + duration,
            claimBlock: start + duration,
            tickSpacing: tick,
            validationHook: hook,
            floorPrice: floorQ96,
            // Full supply at the floor; below it the auction fails and every bid is refunded (no dust winner).
            requiredCurrencyRaised: SafeCast.toUint128(SUPPLY * floorQ96 / Q96),
            auctionStepsData: steps(duration)
        });
    }

    function tickSpacing() public pure returns (uint256) {
        return Q96 / 1e16;
    }

    /// @notice Flat schedule; the last block absorbs rounding so the total equals 1e7 mps.
    function steps(uint64 duration) public pure returns (bytes memory) {
        if (duration < 2) revert DurationTooShort();
        uint24 mps = uint24(MPS / duration);
        uint24 last = uint24(MPS - uint256(mps) * (duration - 1));
        return abi.encodePacked(mps, uint40(duration - 1), last, uint40(1));
    }
}
