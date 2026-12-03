// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title SuccessorShares
/// @notice Claim on a bankrupt agent's successor, sold through a Uniswap CCA. Fixed supply, minted once.
/// @dev No mint, burn hooks, fees or rebasing: CCA requires a plain ERC-20 and checks balance >= totalSupply.
contract SuccessorShares is ERC20 {
    /// @notice Fiduciary case this share class belongs to.
    bytes32 public immutable caseId;
    /// @notice Trustee that received the full supply at deployment.
    address public immutable trustee;

    error ZeroSupply();
    error ZeroTrustee();

    /// @param name_ Token name.
    /// @param symbol_ Token symbol.
    /// @param caseId_ Fiduciary case id.
    /// @param trustee_ Receives the entire supply.
    /// @param supply Total supply in 18-decimal units.
    constructor(string memory name_, string memory symbol_, bytes32 caseId_, address trustee_, uint256 supply)
        ERC20(name_, symbol_)
    {
        if (supply == 0) revert ZeroSupply();
        if (trustee_ == address(0)) revert ZeroTrustee();
        caseId = caseId_;
        trustee = trustee_;
        _mint(trustee_, supply);
    }
}
