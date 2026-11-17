// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.0;

import "./ProjectBase.sol";

/// A project paid in the chain's native currency. The rules are in ProjectBase.
contract NativeProject is ProjectBase {
    // Gas a payee's receive gets: enough for a smart wallet, too little to grief the caller
    uint private constant PAY_GAS = 50_000;

    /// Deployed once as an implementation the Economy clones; the implementation itself is locked
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address payable _economy,
        string memory _name,
        address _author,
        address _contractor,
        address _arbiter,
        string memory _termsHash,
        string memory _repo,
        uint _duration
    ) public payable initializer {
        _initProject(_economy, _name, _author, _contractor, _arbiter, _termsHash, _repo, _duration);
        // Initial funding from the author (if any) is all locked: 0% immediate
        if (msg.value > 0) _fund(_author, msg.value, 0);
    }

    receive() external payable {
        _fund(msg.sender, msg.value, 0); // Default to 0% immediate for direct transfers
    }

    // Legacy function for backwards compatibility - defaults to 0% immediate
    function sendFunds() public payable {
        _fund(msg.sender, msg.value, 0);
    }

    function sendFundsWithImmediate(uint immediateBps) public payable {
        _fund(msg.sender, msg.value, immediateBps);
    }

    // What the Economy's ledger calls the native currency (Economy.NATIVE_CURRENCY)
    address private constant NATIVE_CURRENCY = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    function _currency() internal pure override returns (address) {
        return NATIVE_CURRENCY;
    }

    function _collect(uint amount) internal override {
        require(msg.value >= amount, "Deposit too low");
        _send(msg.sender, msg.value - amount);
    }

    function _send(address to, uint amount) internal override {
        if (amount == 0) return;
        (bool sent, ) = payable(to).call{value: amount}("");
        require(sent, "Failed to send Ether");
    }

    function _pay(address to, uint amount) internal override {
        if (amount == 0) return;
        (bool sent, ) = payable(to).call{value: amount, gas: PAY_GAS}("");
        if (!sent) {
            owed[to] += amount;
            emit PaymentOwed(to, amount);
        }
    }
}
// NativeProject.sol
