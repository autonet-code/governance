// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../IOptionSource.sol";

interface IGovernorPropose {
    function propose(address[] memory targets, uint256[] memory values, bytes[] memory calldatas, string memory description)
        external returns (uint256);
}

interface IWinningOption {
    function winningOption(uint256 proposalId) external view returns (bool decided, uint256 index);
}

contract MockOptionSource is IOptionSource {
    mapping(uint256 => bytes32[]) private _options;
    uint256 public pending;
    uint256 public executedIndex = type(uint256).max;

    function setOptions(uint256 proposalId, bytes32[] calldata hashes) external {
        _options[proposalId] = hashes;
        pending = proposalId;
    }

    function optionCount(uint256 proposalId) external view returns (uint256) { return _options[proposalId].length; }

    function optionHash(uint256 proposalId, uint256 index) external view returns (bytes32) { return _options[proposalId][index]; }

    /// settle() is the election call; anything else (setGovernor) is an ordinary proposal
    function isElectionCall(bytes calldata data) external pure returns (bool) {
        return data.length >= 4 && bytes4(data) == this.settle.selector;
    }

    /// Elections are proposed by their source
    function proposeElection(address gov, string calldata description) external returns (uint256) {
        address[] memory targets = new address[](1);
        targets[0] = address(this);
        bytes[] memory calldatas = new bytes[](1);
        calldatas[0] = abi.encodeCall(this.settle, ());
        return IGovernorPropose(gov).propose(targets, new uint256[](1), calldatas, description);
    }

    function settle() external {
        (bool decided, uint256 index) = IWinningOption(governor).winningOption(pending);
        require(decided, "undecided");
        executedIndex = index;
    }

    address public governor;
    function setGovernor(address g) external { governor = g; }
}
