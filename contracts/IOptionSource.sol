// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// A contract whose proposals are single-choice elections. Options are registered while the
/// proposal is Pending and must not change once voting starts.
interface IOptionSource {
    function optionCount(uint256 proposalId) external view returns (uint256);
    function optionHash(uint256 proposalId, uint256 index) external view returns (bytes32);
    /// True if `data` is this source's election call, the one a proposal executes to act on the
    /// winner. Only such a proposal runs as an election: any other call on the source (its settings,
    /// say) is counted For/Against/Abstain like any proposal, so the REP that opposes it can say so.
    function isElectionCall(bytes calldata data) external view returns (bool);
}
