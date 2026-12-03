// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title AutoAssocProbeChild
/// @notice Empty contract; exists only so its Hedera account properties can be read from the mirror node.
contract AutoAssocProbeChild {}

/// @title AutoAssocProbe
/// @notice Two-level CREATE2 chain mirroring deployer -> factory -> auction, used to check that Hedera
///         passes maxAutomaticTokenAssociations from a parent contract to every contract it creates.
/// @dev Holds nothing and has no functions; deployed through the auto-associating deployer only as a cheap probe.
contract AutoAssocProbe {
    /// @notice The contract this probe created in its constructor.
    address public immutable child;

    constructor() {
        child = address(new AutoAssocProbeChild{salt: bytes32(0)}());
    }
}
