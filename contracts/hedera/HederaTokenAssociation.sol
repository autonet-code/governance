// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice HIP-719: an HTS token's address answers associate() for the
///         caller, which then may hold the token.
interface IHRC719 {
    function associate() external returns (uint256 responseCode);
}

/// @title HederaTokenAssociation
/// @notice For the Hedera build only. On Hedera a native (HTS) token, such
///         as USDC, is delivered only to accounts associated with it, and a
///         contract deployed over JSON-RPC has no automatic associations
///         (HIP-904). A contract that receives index tokens therefore
///         associates itself with each HTS token of the value index before
///         its first payment. Anyone may call it: associating gives the
///         caller nothing and only lets this contract receive the token.
///         The contract holds no state, so inheriting it changes no storage
///         layout.
abstract contract HederaTokenAssociation {
    /// HTS response codes: SUCCESS, and TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT.
    uint256 private constant HTS_SUCCESS = 22;
    uint256 private constant HTS_ALREADY_ASSOCIATED = 194;

    event TokenAssociated(address indexed token, uint256 responseCode);

    error TokenAssociationFailed(address token, uint256 responseCode);

    /// @notice Associate this contract with the HTS token at `token`.
    ///         Already associated counts as done.
    function associateToken(address token) external {
        uint256 code = IHRC719(token).associate();
        if (code != HTS_SUCCESS && code != HTS_ALREADY_ASSOCIATED) {
            revert TokenAssociationFailed(token, code);
        }
        emit TokenAssociated(token, code);
    }
}
