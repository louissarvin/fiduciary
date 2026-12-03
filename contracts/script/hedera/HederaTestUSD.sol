// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title HederaTestUSD
/// @notice Self-issued 6-decimal test currency for the Hedera testnet CCA run; Hedera testnet has no USDC we can get.
/// @dev Fixed supply minted to the deployer. Not a stablecoin, no value.
contract HederaTestUSD is ERC20 {
    error ZeroHolder();

    /// @param holder Receives the entire supply.
    /// @param supply Total supply in 6-decimal units.
    constructor(address holder, uint256 supply) ERC20("Fiduciary Test USD (Hedera testnet)", "tUSD") {
        if (holder == address(0)) revert ZeroHolder();
        _mint(holder, supply);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }
}
