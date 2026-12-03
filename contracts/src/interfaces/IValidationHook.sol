// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Copied verbatim from Uniswap CCA v2.1.0 (a56d422) src/interfaces/IValidationHook.sol.
/// @dev The auction calls it via ValidationHookLib.handleValidate, which wraps any revert in ValidationHookCallFailed(bytes).
interface IValidationHook {
    /// @dev MUST revert if the bid is invalid
    function validate(uint256 maxPrice, uint128 amount, address owner, address sender, bytes calldata hookData) external;
}
