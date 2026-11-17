// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "./Registry.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts/utils/Strings.sol";

interface IEconomyProfile {
    struct UserProfile {
        address[] earnedTokens;
        uint[] earnedAmounts;
        address[] spentTokens;
        uint[] spentAmounts;
        address[] projectsAsAuthor;
        address[] projectsAsContractor;
        address[] projectsAsArbiter;
    }
    function getUser(address userAddress) external view returns (UserProfile memory);
    function ledgerOf(address user) external view returns (address[] memory earnedTokens, uint[] memory earnedAmounts,
        address[] memory spentTokens, uint[] memory spentAmounts);
}

interface IClaimRep {
    function mint(address to, uint256 amount) external;
}

/// @title EconomyRepClaim
/// @notice Mints REP for what a member earned and spent in one Economy, valued at the jurisdiction's
///         parities (`jurisdiction.economy.parity.<token>` in the Registry, constitutional to change: reputation = amount * parity / 1e18,
///         see docs/registry-settings.md), times the module-wide `jurisdiction.economy.rep_rate_bps`
///         (absent: 10000, the full amount; read at claim time like the parity). A RepToken minter, granted when the Economy module is
///         attached and revoked when it is detached. Claims are tracked here, per Economy, so each
///         earning and spending counts once.
contract EconomyRepClaim is Initializable {
    uint256 internal constant PARITY_ONE = 1e18;
    uint256 internal constant BPS = 10000;
    string internal constant REP_RATE_KEY = "jurisdiction.economy.rep_rate_bps";

    IEconomyProfile public economy;
    IClaimRep public repToken;
    Registry public registry;

    mapping(address => mapping(address => uint256)) public claimedEarnings;
    mapping(address => mapping(address => uint256)) public claimedSpendings;

    event ReputationClaimedFromEconomy(address indexed user, uint256 amount);

    /// Deployed once as an implementation; each economy module's claim is a clone initialized by EconomySetup
    constructor() {
        _disableInitializers();
    }

    function initialize(address _economy, address _repToken, address payable _registry) external initializer {
        economy = IEconomyProfile(_economy);
        repToken = IClaimRep(_repToken);
        registry = Registry(_registry);
    }

    /// While the rate is 0 or unreadable, nothing is taken, so nothing accrued is lost: it is claimed once
    /// the rate is set again. A token whose parity can't be read is skipped the same way.
    function claim() external returns (uint256 amount) {
        (bool rateOk, uint256 rate) = _rate();
        if (!rateOk || rate == 0) return 0;
        (address[] memory eTokens, uint[] memory eAmounts, address[] memory sTokens, uint[] memory sAmounts) =
            economy.ledgerOf(msg.sender);
        for (uint256 i = 0; i < eTokens.length; i++) {
            amount += _take(claimedEarnings[msg.sender], eTokens[i], eAmounts[i]);
        }
        for (uint256 i = 0; i < sTokens.length; i++) {
            amount += _take(claimedSpendings[msg.sender], sTokens[i], sAmounts[i]);
        }
        amount = amount * rate / BPS;
        if (amount > 0) {
            repToken.mint(msg.sender, amount);
            emit ReputationClaimedFromEconomy(msg.sender, amount);
        }
    }

    /// @notice REP `user` could claim now.
    function claimable(address user) external view returns (uint256 amount) {
        (bool rateOk, uint256 rate) = _rate();
        if (!rateOk) return 0;
        (address[] memory eTokens, uint[] memory eAmounts, address[] memory sTokens, uint[] memory sAmounts) =
            economy.ledgerOf(user);
        for (uint256 i = 0; i < eTokens.length; i++) amount += _pending(claimedEarnings[user][eTokens[i]], eTokens[i], eAmounts[i]);
        for (uint256 i = 0; i < sTokens.length; i++) amount += _pending(claimedSpendings[user][sTokens[i]], sTokens[i], sAmounts[i]);
        amount = amount * rate / BPS;
    }

    function _pending(uint256 prev, address token, uint256 total) private view returns (uint256) {
        if (total <= prev) return 0;
        (bool ok, uint256 rep) = _reputation(token, total - prev);
        return ok ? rep : 0;
    }

    function _take(mapping(address => uint256) storage claimed, address token, uint256 total) private returns (uint256) {
        uint256 prev = claimed[token];
        if (total <= prev) return 0;
        (bool ok, uint256 rep) = _reputation(token, total - prev);
        if (!ok) return 0; // an unreadable parity: left unclaimed, for when it is fixed
        claimed[token] = total;
        return rep;
    }

    /// The rate in basis points: 10000 when unset
    function _rate() private view returns (bool, uint256) {
        string memory v = registry.getRegistryValue(REP_RATE_KEY);
        if (bytes(v).length == 0) return (true, BPS);
        return Strings.tryParseUint(v);
    }

    /// No parity set: no REP for that token (ok, 0). A parity that isn't a plain number: not ok.
    function _reputation(address token, uint256 amount) private view returns (bool, uint256) {
        string memory v = registry.getRegistryValue(string.concat("jurisdiction.economy.parity.", Strings.toHexString(token)));
        if (bytes(v).length == 0) return (true, 0);
        (bool ok, uint256 parity) = Strings.tryParseUint(v);
        return (ok, ok ? amount * parity / PARITY_ONE : 0);
    }
}
