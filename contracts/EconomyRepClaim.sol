// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "./Registry.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts/utils/Strings.sol";

interface IEconomyProfile {
    function earningsOf(address user) external view returns (address[] memory tokens, uint[] memory amounts);
    function recordedSpendingsOf(address user) external view returns (address[] memory tokens, uint[] memory amounts);
    function backedCount(address user) external view returns (uint);
    function backedSpendings(address user, uint start, uint count) external view
        returns (address[] memory projects, address[] memory tokens, uint[] memory amounts);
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
///         earning and spending counts once: earnings per token, spending per backed project.
contract EconomyRepClaim is Initializable {
    uint256 internal constant PARITY_ONE = 1e18;
    uint256 internal constant BPS = 10000;
    string internal constant REP_RATE_KEY = "jurisdiction.economy.rep_rate_bps";

    IEconomyProfile public economy;
    IClaimRep public repToken;
    Registry public registry;

    mapping(address => mapping(address => uint256)) public claimedEarnings;  // user => token => earnings claimed
    mapping(address => mapping(address => uint256)) public claimedOnProject; // user => project => spending on it claimed
    mapping(address => mapping(address => uint256)) public claimedRecorded;  // user => token => recorded spending claimed
    // user => token => all the spending claimed in that token, on projects and recorded: a total for display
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
    function claim() external returns (uint256) {
        return _claim(0, type(uint256).max);
    }

    /// The same, counting the spending on only `count` of the caller's backed projects, from index
    /// `start` (see Economy.backedCount). Every backed project is read on each claim, so a member who
    /// backed more than one transaction can read claims in ranges; earnings are counted every time.
    function claimRange(uint256 start, uint256 count) external returns (uint256) {
        return _claim(start, count);
    }

    function _claim(uint256 start, uint256 count) private returns (uint256 amount) {
        (bool rateOk, uint256 rate) = _rate();
        if (!rateOk || rate == 0) return 0;
        address user = msg.sender;

        (address[] memory tokens, uint[] memory amounts) = economy.earningsOf(user);
        for (uint256 i = 0; i < tokens.length; i++) {
            (uint256 rep, ) = _take(claimedEarnings[user], tokens[i], tokens[i], amounts[i]);
            amount += rep;
        }
        (tokens, amounts) = economy.recordedSpendingsOf(user);
        for (uint256 i = 0; i < tokens.length; i++) {
            (uint256 rep, uint256 taken) = _take(claimedRecorded[user], tokens[i], tokens[i], amounts[i]);
            amount += rep;
            if (taken > 0) claimedSpendings[user][tokens[i]] += taken;
        }
        address[] memory projects;
        (projects, tokens, amounts) = economy.backedSpendings(user, start, count);
        for (uint256 i = 0; i < projects.length; i++) {
            (uint256 rep, uint256 taken) = _take(claimedOnProject[user], projects[i], tokens[i], amounts[i]);
            amount += rep;
            if (taken > 0) claimedSpendings[user][tokens[i]] += taken;
        }

        amount = amount * rate / BPS;
        if (amount > 0) {
            repToken.mint(user, amount);
            emit ReputationClaimedFromEconomy(user, amount);
        }
    }

    /// @notice REP `user` could claim now.
    function claimable(address user) external view returns (uint256) {
        return claimableRange(user, 0, type(uint256).max);
    }

    /// @notice REP `user` could claim now with `claimRange(start, count)`.
    function claimableRange(address user, uint256 start, uint256 count) public view returns (uint256 amount) {
        (bool rateOk, uint256 rate) = _rate();
        if (!rateOk) return 0;
        (address[] memory tokens, uint[] memory amounts) = economy.earningsOf(user);
        for (uint256 i = 0; i < tokens.length; i++) amount += _pending(claimedEarnings[user][tokens[i]], tokens[i], amounts[i]);
        (tokens, amounts) = economy.recordedSpendingsOf(user);
        for (uint256 i = 0; i < tokens.length; i++) amount += _pending(claimedRecorded[user][tokens[i]], tokens[i], amounts[i]);
        address[] memory projects;
        (projects, tokens, amounts) = economy.backedSpendings(user, start, count);
        for (uint256 i = 0; i < projects.length; i++) amount += _pending(claimedOnProject[user][projects[i]], tokens[i], amounts[i]);
        amount = amount * rate / BPS;
    }

    function _pending(uint256 prev, address token, uint256 total) private view returns (uint256) {
        if (total <= prev) return 0;
        (bool ok, uint256 rep) = _reputation(token, total - prev);
        return ok ? rep : 0;
    }

    // Takes what `total` adds over the mark kept under `key` (a token, or a project): the REP it is
    // worth in `token`, and the amount taken
    function _take(mapping(address => uint256) storage claimed, address key, address token, uint256 total)
        private returns (uint256 rep, uint256 taken)
    {
        uint256 prev = claimed[key];
        if (total <= prev) return (0, 0);
        bool ok;
        (ok, rep) = _reputation(token, total - prev);
        if (!ok) return (0, 0); // an unreadable parity: left unclaimed, for when it is fixed
        claimed[key] = total;
        taken = total - prev;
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
