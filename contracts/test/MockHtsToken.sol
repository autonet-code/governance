// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Test stand-in for an HTS token (Hedera build): a 6-decimal ERC20 with the HIP-719 facade. associate()
/// returns the response code the test sets and records the caller; a transfer to a contract that has
/// not associated reverts, as HTS refuses it.
contract MockHtsToken is ERC20 {
    uint256 public nextCode = 22;
    mapping(address => bool) public associated;

    constructor() ERC20("Mock HTS USDC", "USDC") {
        _mint(msg.sender, 1_000_000 * 10 ** 6);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function setNextCode(uint256 code) external {
        nextCode = code;
    }

    function associate() external returns (uint256) {
        if (nextCode == 22 || nextCode == 194) associated[msg.sender] = true;
        return nextCode;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(to == address(0) || to.code.length == 0 || associated[to], "TOKEN_NOT_ASSOCIATED_TO_ACCOUNT");
        super._update(from, to, value);
    }
}
