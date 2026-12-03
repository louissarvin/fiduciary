// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IValidationHook} from "./interfaces/IValidationHook.sol";

/// @title MinBidHook
/// @notice Stateless CCA validation hook: enforces a minimum bid and, optionally, a bid owner that holds a private key.
/// @dev No storage, so one deployment serves every auction in the same currency.
///      The minimum bounds a bid-spam stall by capital; the key check keeps the winner's address usable on Hedera.
contract MinBidHook is IValidationHook, IERC165 {
    /// @notice Smallest accepted bid in currency atomic units (micro-USDC for USDC).
    uint128 public immutable minBidAmount;
    /// @notice If true, the owner must be the tx signer or an EIP-7702 delegated EOA, and not a Hedera long-zero address.
    bool public immutable requireEoaOwner;

    error BidBelowMinimum(uint128 amount, uint128 minimum);
    error OwnerNotEOA(address owner);
    error NoRules();

    // EIP-7702 delegation designator: 0xef0100 || address (23 bytes).
    bytes3 internal constant DELEGATION_PREFIX = 0xef0100;
    uint256 internal constant DELEGATION_LENGTH = 23;

    /// @param minBidAmount_ Minimum bid amount; 0 disables the check.
    /// @param requireEoaOwner_ Enables the owner key check.
    constructor(uint128 minBidAmount_, bool requireEoaOwner_) {
        if (minBidAmount_ == 0 && !requireEoaOwner_) revert NoRules();
        minBidAmount = minBidAmount_;
        requireEoaOwner = requireEoaOwner_;
    }

    /// @inheritdoc IValidationHook
    function validate(uint256, uint128 amount, address owner, address, bytes calldata) external view {
        if (amount < minBidAmount) revert BidBelowMinimum(amount, minBidAmount);
        if (requireEoaOwner && !_hasKey(owner)) revert OwnerNotEOA(owner);
    }

    /// @inheritdoc IERC165
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IValidationHook).interfaceId || interfaceId == type(IERC165).interfaceId;
    }

    /// @dev Empty code is not proof of a key (counterfactual or in-construction contracts), so accept only
    ///      tx.origin (EIP-3607: a tx sender has no code but a designator) or an account carrying a designator.
    function _hasKey(address owner) internal view returns (bool) {
        // HIP-583 long-zero alias (leftmost 12 bytes zero): a Hedera account with no EVM alias, unusable as a successor.
        if (uint160(owner) >> 64 == 0) return false;
        // Identity check, not authorization: tx.origin is the signer.
        // forge-lint: disable-next-line(tx-origin)
        if (owner == tx.origin) return true;
        if (owner.code.length != DELEGATION_LENGTH) return false;
        // forge-lint: disable-next-line(unsafe-typecast)
        return bytes3(owner.code) == DELEGATION_PREFIX;
    }
}
