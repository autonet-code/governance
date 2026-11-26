// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

/// @notice The read surface of the autonet Substrate this claim depends on. `earnedValue` is each
///         earner's cumulative REP value from the tool pools, in 6-decimal value units, and only grows:
///         the Substrate adds a claim's token amounts at the parities stored when its epoch was
///         anchored, plus each leaf's seed of the REP floor, capped per epoch at the floor stored at
///         the anchor before. So it is bounded by the fees the pools collected plus at most one floor
///         per anchored epoch. Service revenue earns no REP.
interface ISubstrateEarnings {
    function earnedValue(address earner) external view returns (uint256);
    function isRegistered(address agent) external view returns (bool);
    function getAgentOwner(address agent) external view returns (address);
}

/// @notice Minimal mint surface of RepToken this rail needs. RepToken.mint is
///         gated to `admin || minters[msg.sender]`; this contract must be granted
///         minter rights by the DAO timelock (RepToken.setMinter is
///         admin/timelock-gated). See the governance-action note in the contract
///         header and scripts/deploy-autonet-rep-claim.js.
interface IMintableRepToken {
    function mint(address to, uint256 amount) external;
    function mintDelegated(address to, uint256 amount) external;
}

/// @title AutonetRepClaim
/// @notice REP as a pull claim on autonet earnings: voice is always work-backed. An earner mints REP
///         only against value a ratified close paid it from the tool pools (Substrate.earnedValue).
///
///         The rate is fixed: 1 value unit (1e6, one US dollar at a parity of 1e30 for USDC) mints one
///         whole REP. REP is only ever used as a share, so a constant rate cancels out of every share
///         computation; a governable rate would be a lever to reprice voice. No admin, no pause.
///
///         claim(x): anyone may trigger it for any earner. It reads x's earnedValue, subtracts the
///         watermark, mints the difference x 1e12 to recipientOf(x) and advances the watermark. REP
///         goes to households, never to agent keys: a registered agent's earnings mint to its owner
///         wallet, revoked or not (the work it did still counts for its household); any other address
///         claims for itself. The watermark runs over a monotonic base, so nothing counts twice.
///
///         The claim must be a minter on the RepToken; attaching the autonet module grants it.
contract AutonetRepClaim is Initializable {
    /// @notice The autonet Substrate contract this rail reads earnings from.
    ISubstrateEarnings public substrate;

    /// @notice The RepToken this rail mints. This contract must be a minter on it.
    IMintableRepToken public repToken;

    /// @dev Value units are 6-decimal and RepToken is 18-decimal: one value unit (1e6) mints one
    ///      whole REP, so a delta scales by 1e12, exactly.
    uint256 public constant VALUE_UNIT = 1e6;
    uint256 public constant REP_DECIMALS = 1e18;
    uint256 public constant REP_PER_VALUE_BASE = REP_DECIMALS / VALUE_UNIT; // == 1e12

    /// @dev earner => cumulative earned value (6-decimal units) already claimed.
    ///      The per-earner watermark over its monotonic earnings base. Double-count is impossible: each claim mints
    ///      only (base - watermark) and advances the watermark to base.
    mapping(address => uint256) public claimedEarnings;

    /// @notice Emitted per successful claim. `earningsDelta` is in 6-decimal value units;
    ///         `repMinted` is in 18-decimal REP (earningsDelta * 1e12).
    event RepClaimed(address indexed earner, address indexed to, uint256 earningsDelta, uint256 repMinted);

    error ZeroAddress();
    error LengthMismatch();
    error NothingToClaim();

    /// Deployed once as an implementation; each claim is a clone (EIP-1167) initialized in the
    /// transaction that creates it (AutonetSetup, or a deploy script)
    constructor() {
        _disableInitializers();
    }

    /// @param _substrate       autonet Substrate.sol address (earnings source).
    /// @param _repToken        RepToken address (mint target). This contract must
    ///                         be granted minter rights on it by the timelock (see
    ///                         the header's MINTER WIRING note).
    /// @param genesisHolders   One-time genesis REP seed recipients (the youth
    ///                         defense that replaces the retired supply-pegged β).
    ///                         Minted at deploy, visible on-chain, and DILUTES
    ///                         automatically as real earnings mint new REP.
    /// @param genesisAmounts   REP amounts (18-decimal) for each genesis holder.
    ///                         Amounts are a deploy-time launch decision; this
    ///                         constructor only provides the mechanism.
    ///
    /// @dev    The genesis mint requires this contract to already be a minter on
    ///         RepToken when it is initialized. If genesisHolders is empty the
    ///         minter grant may follow deploy; if non-empty, grant minter rights
    ///         to the PRECOMPUTED claim address (or deploy as admin) BEFORE
    ///         initialize runs, or pass an empty genesis array and seed via a
    ///         separate governance mint. scripts/deploy-autonet-rep-claim.js
    ///         documents both orderings.
    function initialize(
        address _substrate,
        address _repToken,
        address[] memory genesisHolders,
        uint256[] memory genesisAmounts
    ) external initializer {
        if (_substrate == address(0) || _repToken == address(0)) revert ZeroAddress();
        if (genesisHolders.length != genesisAmounts.length) revert LengthMismatch();

        substrate = ISubstrateEarnings(_substrate);
        repToken = IMintableRepToken(_repToken);

        for (uint256 i = 0; i < genesisHolders.length; i++) {
            if (genesisHolders[i] == address(0)) revert ZeroAddress();
            // Zero amounts are permitted (a placeholder holder), but there is no
            // reason to; the mint below simply no-ops for a zero amount.
            if (genesisAmounts[i] > 0) {
                repToken.mint(genesisHolders[i], genesisAmounts[i]);
            }
        }
    }

    /// @notice The cumulative earnings base of `earner`: the REP value it claimed from the tool pools,
    ///         in 6-decimal value units, a monotonic ledger.
    function earningsBase(address earner) public view returns (uint256) {
        return substrate.earnedValue(earner);
    }

    /// @notice Where `earner`'s REP mints: a registered agent's owner wallet, else
    ///         the earner itself (a household owner wallet).
    function recipientOf(address earner) public view returns (address) {
        if (!substrate.isRegistered(earner)) return earner;
        address owner = substrate.getAgentOwner(earner);
        return owner == address(0) ? earner : owner;
    }

    /// @notice The REP `earner`'s earnings could mint right now (18-decimal), = the
    ///         unclaimed value delta scaled by 1e12. Zero if nothing new was earned.
    function claimable(address earner) external view returns (uint256) {
        uint256 base = earningsBase(earner);
        uint256 watermark = claimedEarnings[earner];
        if (base <= watermark) return 0;
        return (base - watermark) * REP_PER_VALUE_BASE;
    }

    /// @notice Mint `earner`'s unclaimed REP 1:1 (whole-token) to recipientOf(earner)
    ///         and advance its watermark. Permissionless trigger: anyone may call
    ///         claim for any earner; REP never mints to the caller.
    ///         Reverts NothingToClaim on a zero delta.
    function claim(address earner) external {
        if (earner == address(0)) revert ZeroAddress();

        uint256 base = earningsBase(earner);
        uint256 watermark = claimedEarnings[earner];
        if (base <= watermark) revert NothingToClaim();

        uint256 earningsDelta = base - watermark;      // 6-decimal value units
        uint256 repMinted = earningsDelta * REP_PER_VALUE_BASE; // 18-decimal REP
        address to = recipientOf(earner);

        claimedEarnings[earner] = base;
        // The household votes its own REP unless it already chose a delegate (typically its
        // daemon's operator key, which is drawn for and votes in anchor elections)
        repToken.mintDelegated(to, repMinted);

        emit RepClaimed(earner, to, earningsDelta, repMinted);
    }
}
