// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "../AutonetVault.sol";
import "../AutonetRepClaim.sol";
import "../ToolBond.sol";
import "./ModuleSetup.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/governance/IGovernor.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

interface IOptionSourceAdmin {
    function setOptionSource(address source, bool allowed) external;
}

/// The Substrate's setup (the setup calls it on a fresh proxy, after the contracts that need its address)
interface ISubstrateInit {
    function initialize(address treasury, address vaultMinter, address governor, address anchorer, bytes32 genesisRoot,
        string calldata name, string calldata symbol, uint16 serviceFeeBps, uint16 feeTreasuryBps) external;
}

interface IAnchorElectionInit {
    function initialize(address substrate, address governor, address repToken) external;
}

interface IServiceRegistryInit {
    function initialize(address substrate) external;
}

interface IPaymentChannelInit {
    function initialize(address substrate, uint256 challengeWindow) external;
}

/// @title AutonetSetup
/// @notice The `autonet` module: a jurisdiction's whole Autonet layer in one transaction. The
///         Substrate, AnchorElection, AutonetVault, AutonetRepClaim, ToolBond, ServiceRegistry and
///         PaymentChannel, wired to the jurisdiction's timelock (governor), Registry (treasury)
///         and RepToken. Attaching it grants the REP claim minter rights and the bond slasher rights,
///         approves the AnchorElection as an option source on the governor (each epoch anchor is a
///         single-choice election, and the election is the Substrate's anchorer from the start),
///         and records the jurisdiction.autonet.* entries the daemon joins a jurisdiction from,
///         including the charter (jurisdiction.autonet.charter, its full JSON text) and the epoch
///         rules version (jurisdiction.autonet.epoch_rules), which the DAO changes by proposal like any
///         registry entry.
///
///         Every contract comes from an implementation fixed when this contract is deployed, so a
///         preparer chooses parameters but never the code. The Substrate is an ERC-1967 proxy (UUPS)
///         only the jurisdiction's timelock can upgrade, by a constitutional proposal, so ATN keeps its
///         address across fixes; the others are clones (EIP-1167). Each is initialized in the same
///         transaction. The proxy is created first and initialized last: the vault (its minter) and
///         the election (its anchorer) need its address, and it needs theirs.
contract AutonetSetup is ModuleSetup {
    struct AutonetParams {
        uint256 challengeWindow;   // PaymentChannel
        string charter;            // the charter's JSON text the daemons follow ('' = none recorded)
        string epochRules;         // the epoch math version the daemons must support ('' = none recorded)
        bytes32 genesisRoot;       // Substrate's ATN genesis claim root, carried over by a fork or split (0 = none)
        uint16 serviceFeeBps;      // Substrate's service fee, 50..1000 (the Substrate enforces it); governed afterwards
        uint16 feeTreasuryBps;     // the fee's share to the treasury, at most 9000; the rest burns into the tool pool
    }

    struct Deployment {
        address substrate;
        address anchorElection;
        address vault;
        address repClaim;
        address toolBond;
        address serviceRegistry;
        address paymentChannel;
        string charter;
        string epochRules;
    }

    // Implementations: each launch's Substrate proxies to the first, and the rest are clones
    address public immutable substrateImpl;
    address public immutable serviceRegistryImpl;
    address public immutable paymentChannelImpl;
    address public immutable anchorElectionImpl;
    address public immutable toolBondImpl;
    address public immutable vaultImpl;
    address public immutable repClaimImpl;

    mapping(uint256 => Deployment) private _deployments;

    constructor(
        address _substrateImpl,
        address _serviceRegistryImpl,
        address _paymentChannelImpl,
        address _anchorElectionImpl,
        address _toolBondImpl,
        address _vaultImpl,
        address _repClaimImpl
    ) {
        substrateImpl = _substrateImpl;
        serviceRegistryImpl = _serviceRegistryImpl;
        paymentChannelImpl = _paymentChannelImpl;
        anchorElectionImpl = _anchorElectionImpl;
        toolBondImpl = _toolBondImpl;
        vaultImpl = _vaultImpl;
        repClaimImpl = _repClaimImpl;
    }

    function moduleName() public pure override returns (string memory) {
        return "autonet";
    }

    function deploymentOf(uint256 id) external view returns (Deployment memory) {
        return _deployments[id];
    }

    /// @param data abi.encode(AutonetParams, ToolBond.Params)
    function _prepare(uint256 id, Core calldata core, bytes calldata data) internal override returns (address) {
        (AutonetParams memory s, ToolBond.Params memory b) = abi.decode(data, (AutonetParams, ToolBond.Params));
        Deployment memory d;
        (d.charter, d.epochRules) = (s.charter, s.epochRules);

        // The proxy first, uninitialized (nothing outside this transaction sees it so), for its address
        d.substrate = address(new ERC1967Proxy(substrateImpl, ""));
        d.vault = Clones.clone(vaultImpl);
        AutonetVault(d.vault).initialize(d.substrate, core.registry, core.timelock);
        d.anchorElection = Clones.clone(anchorElectionImpl);
        IAnchorElectionInit(d.anchorElection).initialize(d.substrate, core.governor, core.token);
        // The timelock governs it, the vault mints, the election anchors epochs; ATN is named after
        // the jurisdiction
        ISubstrateInit(d.substrate).initialize(core.registry, d.vault, core.timelock, d.anchorElection, s.genesisRoot,
            string.concat(IGovernor(core.governor).name(), " ATN"), atnSymbol(IERC20Metadata(core.token).symbol()),
            s.serviceFeeBps, s.feeTreasuryBps);

        d.repClaim = Clones.clone(repClaimImpl);
        AutonetRepClaim(d.repClaim).initialize(d.substrate, core.token, new address[](0), new uint256[](0));
        d.toolBond = Clones.clone(toolBondImpl);
        ToolBond(d.toolBond).initialize(d.substrate, core.token, core.registry, core.timelock, b);
        d.serviceRegistry = Clones.clone(serviceRegistryImpl);
        IServiceRegistryInit(d.serviceRegistry).initialize(d.substrate);
        d.paymentChannel = Clones.clone(paymentChannelImpl);
        IPaymentChannelInit(d.paymentChannel).initialize(d.substrate, s.challengeWindow);

        _deployments[id] = d;
        return d.substrate;
    }

    /// @notice ATN's symbol for a RepToken symbol: its first 8 characters and "ATN" (REP gives REPATN),
    ///         at most 11 characters, as MetaMask allows. A multibyte character is never cut in half.
    function atnSymbol(string memory repSymbol) public pure returns (string memory) {
        bytes memory b = bytes(repSymbol);
        uint256 end;
        for (uint256 chars; end < b.length && chars < 8; chars++) {
            uint8 c = uint8(b[end]);
            end += c < 0x80 ? 1 : c < 0xE0 ? 2 : c < 0xF0 ? 3 : 4;
        }
        if (end > b.length) end = b.length;
        bytes memory head = new bytes(end);
        for (uint256 i; i < end; i++) head[i] = b[i];
        return string.concat(string(head), "ATN");
    }

    function _describe(uint256 id, Core memory core, Prepared memory p) internal view override {
        Deployment memory d = _deployments[id];
        p.helpers = new address[](6);
        (p.helpers[0], p.helpers[1], p.helpers[2], p.helpers[3]) = (d.vault, d.repClaim, d.toolBond, d.serviceRegistry);
        (p.helpers[4], p.helpers[5]) = (d.paymentChannel, d.anchorElection);
        _repGrants(p, core.token, _one(d.repClaim), _one(d.toolBond));
        _optionSource(p, core.governor, d.anchorElection);
        string[11] memory n = ["substrate", "vault", "rep_claim", "tool_bond", "service_registry",
            "payment_channel", "rep_token", "dao", "timelock", "registry", "anchor_election"];
        address[11] memory a = [d.substrate, d.vault, d.repClaim, d.toolBond, d.serviceRegistry,
            d.paymentChannel, core.token, core.governor, core.timelock, address(core.registry), d.anchorElection];
        string[] memory names = new string[](11);
        address[] memory addrs = new address[](11);
        for (uint256 i = 0; i < 11; i++) (names[i], addrs[i]) = (n[i], a[i]);
        _entries(p, "jurisdiction.autonet.", names, addrs);
        // The charter and the epoch rules version, each recorded only when given
        bool charter = bytes(d.charter).length > 0;
        bool rules = bytes(d.epochRules).length > 0;
        if (!charter && !rules) return;
        uint256 n2 = 11 + (charter ? 1 : 0) + (rules ? 1 : 0);
        string[] memory keys = new string[](n2);
        string[] memory values = new string[](n2);
        for (uint256 i = 0; i < 11; i++) (keys[i], values[i]) = (p.registryKeys[i], p.registryValues[i]);
        if (charter) (keys[11], values[11]) = ("jurisdiction.autonet.charter", d.charter);
        if (rules) (keys[n2 - 1], values[n2 - 1]) = ("jurisdiction.autonet.epoch_rules", d.epochRules);
        (p.registryKeys, p.registryValues) = (keys, values);
    }

    /// @dev Install approves the election as an option source on the governor; uninstall revokes it
    function _optionSource(Prepared memory p, address governor, address election) private pure {
        uint256 n = p.install.length;
        Action[] memory ins = new Action[](n + 1);
        Action[] memory un = new Action[](n + 1);
        for (uint256 i = 0; i < n; i++) (ins[i], un[i]) = (p.install[i], p.uninstall[i]);
        ins[n] = Action(governor, abi.encodeCall(IOptionSourceAdmin.setOptionSource, (election, true)));
        un[n] = Action(governor, abi.encodeCall(IOptionSourceAdmin.setOptionSource, (election, false)));
        (p.install, p.uninstall) = (ins, un);
    }
}
