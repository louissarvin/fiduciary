// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Minimal interfaces for Uniswap Continuous Clearing Auction v2.1.0 (a56d422).
// Installing the repo pulls liquidity-launcher, whose nested OpenZeppelin submodule needs SSH, so structs are copied
// verbatim; ABI compatibility with the deployed factory is proven by the Sepolia fork test.

struct AuctionParameters {
    address currency;
    address tokensRecipient;
    address fundsRecipient;
    uint64 startBlock;
    uint64 endBlock;
    uint64 claimBlock;
    uint256 tickSpacing;
    address validationHook;
    uint256 floorPrice;
    uint128 requiredCurrencyRaised;
    bytes auctionStepsData;
}

struct Checkpoint {
    uint256 clearingPrice;
    uint256 currencyRaisedAtClearingPriceQ96X7; // ValueX7 UDVT over uint256
    uint256 cumulativeMpsPerPrice;
    uint24 cumulativeMps;
    uint64 prev;
    uint64 next;
}

struct Bid {
    uint64 startBlock;
    uint24 startCumulativeMps;
    uint64 exitedBlock;
    uint256 maxPrice;
    address owner;
    uint256 amountQ96;
    uint256 tokensFilled;
}

struct AuctionState {
    Checkpoint checkpoint;
    uint256 currencyRaised;
    uint256 totalCleared;
    bool isGraduated;
}

interface ICCAFactory {
    function create(address token, uint256 amount, bytes calldata configData, bytes32 salt)
        external
        returns (address);

    function getAddress(address token, uint256 amount, bytes calldata configData, bytes32 salt, address sender)
        external
        view
        returns (address);
}

interface ICCA {
    event BidExited(uint256 indexed bidId, address indexed owner, uint256 tokensFilled, uint256 currencyRefunded);

    function onTokensReceived() external;
    function submitBid(uint256 maxPrice, uint128 amount, address owner, uint256 prevTickPrice, bytes calldata hookData)
        external
        payable
        returns (uint256 bidId);
    function submitBid(uint256 maxPrice, uint128 amount, address owner, bytes calldata hookData)
        external
        payable
        returns (uint256 bidId);
    function checkpoint() external returns (Checkpoint memory);
    function exitBid(uint256 bidId) external;
    function exitPartiallyFilledBid(uint256 bidId, uint64 lastFullyFilledCheckpointBlock, uint64 outbidBlock)
        external;
    function claimTokens(uint256 bidId) external;
    function claimTokensBatch(address owner, uint256[] calldata bidIds) external;
    function sweepCurrency() external;
    function sweepUnsoldTokens() external;
    function sweepCurrencyBlock() external view returns (uint256);
    function sweepUnsoldTokensBlock() external view returns (uint256);

    function clearingPrice() external view returns (uint256);
    function isGraduated() external view returns (bool);
    function checkpoints(uint64 blockNumber) external view returns (Checkpoint memory);
    function latestCheckpoint() external view returns (Checkpoint memory);
    function bids(uint256 bidId) external view returns (Bid memory);
    function nextBidId() external view returns (uint256);
    function currencyRaised() external view returns (uint256);
    function totalCleared() external view returns (uint256);
    function totalSupply() external view returns (uint128);
    function token() external view returns (address);
    function endBlock() external view returns (uint64);
    function claimBlock() external view returns (uint64);
}

interface ICCALens {
    function state(address auction) external returns (AuctionState memory);
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}
