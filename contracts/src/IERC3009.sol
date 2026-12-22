// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice EIP-3009 as implemented by Circle's USDC (FiatTokenV2_2), including on Base.
///         receiveWithAuthorization requires msg.sender == to, so a signed transfer can't be front-run
///         into a different call.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;

    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}
