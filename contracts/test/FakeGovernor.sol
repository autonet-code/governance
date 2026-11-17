// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Claims a real jurisdiction's token and timelock without being its governor
contract FakeGovernor {
    address public token;
    address public timelock;
    string public name = "Fake";

    constructor(address _token, address _timelock) {
        (token, timelock) = (_token, _timelock);
    }
}
