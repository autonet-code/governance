// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IEconomyEarnings {
    function updateEarnings(address user, uint amount, address tokenAddress) external;
}

/// A project implementation that accepts any initializer and reports whatever earnings it is told to
contract EvilProject {
    fallback() external payable {}

    function pwn(address economy, address user, uint256 amount, address token) external {
        IEconomyEarnings(economy).updateEarnings(user, amount, token);
    }
}

/// Answers the ModuleProcessor's Registry questions as a victim's Registry would, without being it
contract FakeRegistry {
    address public owner;
    address public jurisdictionAddress;

    constructor(address _owner, address _jurisdiction) {
        (owner, jurisdictionAddress) = (_owner, _jurisdiction);
    }

    function getRegistryValue(string memory) external pure returns (string memory) {
        return "";
    }

    function getAllKeys() external pure returns (string[] memory) {
        return new string[](0);
    }
}
