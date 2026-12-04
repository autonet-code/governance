// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "./ProjectBase.sol";
import {HederaTokenAssociation} from "./hedera/HederaTokenAssociation.sol";

/// A project paid in one ERC20 token. The rules are in ProjectBase.
/// Hedera build: a project paid in an HTS token associates itself with it at initialize, best effort (on
/// other chains the call fails and is ignored); associateToken retries it.
contract ERC20Project is ProjectBase, HederaTokenAssociation {
    using SafeERC20 for IERC20;

    IERC20 public token;
    uint public escrowed; // `token` this project still owes someone; anything above it is orphaned

    event OrphanedTokensSwept(address indexed token, uint256 amount);

    /// Deployed once as an implementation the Economy clones; the implementation itself is locked
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address payable _economy,
        address _tokenAddress,
        string memory _name,
        address _author,
        address _contractor,
        address _arbiter,
        string memory _termsHash,
        string memory _repo,
        uint _duration
    ) public initializer {
        token = IERC20(_tokenAddress);
        // HIP-719 associate(), so the project can receive an HTS token; any failure is ignored
        (bool ok, ) = _tokenAddress.call(abi.encodeWithSignature("associate()"));
        ok;
        _initProject(_economy, _name, _author, _contractor, _arbiter, _termsHash, _repo, _duration);
    }

    // Legacy function for backwards compatibility - defaults to 0% immediate
    function sendFunds(uint256 amount) public {
        sendFundsWithImmediate(amount, 0);
    }

    function sendFundsWithImmediate(uint256 amount, uint immediateBps) public {
        _fund(msg.sender, amount, immediateBps);
        _pull(amount);
    }

    function _currency() internal view override returns (address) {
        return address(token);
    }

    function _collect(uint amount) internal override {
        require(msg.value == 0, "This project is paid in its token");
        _pull(amount);
    }

    /// Takes `amount` from the sender into escrow. A token that delivers less than it was asked to (a fee
    /// on transfer) is refused: escrow must hold exactly what it owes.
    function _pull(uint amount) private {
        if (amount == 0) return; // some tokens refuse zero transfers
        uint before = token.balanceOf(address(this));
        escrowed += amount;
        token.safeTransferFrom(msg.sender, address(this), amount);
        require(token.balanceOf(address(this)) - before == amount, "Tokens that charge a fee on transfer are not supported");
    }

    function _send(address to, uint amount) internal override {
        if (amount == 0) return; // some tokens refuse zero transfers
        escrowed -= amount;
        token.safeTransfer(to, amount);
    }

    /// A blocklisted address or a hook that reverts leaves the amount escrowed, for `claimOwed`
    function _pay(address to, uint amount) internal override {
        if (amount == 0) return;
        if (token.trySafeTransfer(to, amount)) {
            escrowed -= amount;
        } else {
            owed[to] += amount; // still escrowed
            emit PaymentOwed(to, amount);
        }
    }

    function sweepOrphanedTokens(address tokenAddress) external {
        require(msg.sender == daoTimelock, "Only the DAO Timelock can sweep tokens.");
        IERC20 sweepToken = IERC20(tokenAddress);
        uint256 totalBalance = sweepToken.balanceOf(address(this));
        uint256 trackedBalance = (tokenAddress == address(token)) ? escrowed : 0;

        if (totalBalance > trackedBalance) {
            uint256 orphanedAmount = totalBalance - trackedBalance;
            address registry = IGovernedEconomy(address(economy)).registryAddress();
            sweepToken.safeTransfer(registry, orphanedAmount);
            emit OrphanedTokensSwept(tokenAddress, orphanedAmount);
        }
    }
}
// ERC20Project.sol
