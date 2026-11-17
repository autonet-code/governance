// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";
import {TimelockControllerUpgradeable} from "@openzeppelin/contracts-upgradeable/governance/TimelockControllerUpgradeable.sol";
import "../Registry.sol";
import "../RepToken.sol";
import "../Dao.sol";
import "../JurisdictionTimelock.sol";
import "../IAdminToken.sol";
import "../modules/ModuleProcessor.sol";

/// @title JurisdictionFactory
/// @notice Creates every DAO: a core of Governor, TimelockController, Registry and governance token
///         (a non-transferable RepToken), plus
///         any modules (docs/modules.md), the Economy among them.
///
///         `deploy` creates a DAO with no modules in one transaction. With modules: `deployCore`,
///         then anyone prepares each module's installation for that core (IModuleSetup), then
///         `finalize` attaches them in order (so a module comes after the ones it depends on),
///         using the same checks as a later attach proposal (ModuleProcessor), and hands
///         everything to the timelock. Until then this factory is the token's admin and the
///         Registry's owner, which is what lets it attach modules without a proposal; it executes
///         a module's actions only against that DAO's own token and Registry. A pending core can
///         be finalized only by the account that deployed it.
///
///         The core's four contracts are clones (EIP-1167) of implementations deployed once with the
///         suite, each initialized here in the same transaction that creates it: a DAO costs a few
///         small proxies instead of four full contracts.
contract JurisdictionFactory {
    struct CoreParams {
        string name;
        string symbol;
        string description;
        address[] initialMembers;
        uint256[] initialAmounts;
        uint48 votingDelay;        // minutes
        uint32 votingPeriod;       // minutes
        uint256 proposalThreshold;
        uint8 quorumFraction;      // percent of supply
        uint256 executionDelay;    // seconds
        uint256 supermajorityBps;  // share of all REP a constitutional proposal needs (5001..10000; 0: 6667)
    }

    struct ModuleRef {
        IModuleSetup setup;
        uint256 id;
    }

    struct Pending {
        address originator;
        Core core;
        CoreParams params;
    }

    address public immutable timelockImplementation;
    address public immutable registryImplementation;
    address public immutable tokenImplementation;
    address public immutable governorImplementation;
    ModuleProcessor public immutable processor;

    /// Default share of all REP a constitutional proposal needs (two thirds)
    uint256 public constant DEFAULT_SUPERMAJORITY_BPS = 6667;

    mapping(address => Pending) private _pending; // by registry

    event CoreDeployed(address indexed originator, address registry, address timelock, address token, address indexed governor);
    event ModuleAttached(address indexed governor, string name, address setup, uint256 id);
    // Indexer compatibility: the event every DAO factory has emitted
    event NewDaoCreated(
        address indexed dao,
        address token,
        address[] initialMembers,
        uint256[] initialAmounts,
        string name,
        string symbol,
        string description,
        uint256 executionDelay,
        address registry,
        string[] keys,
        string[] values
    );

    error NotPending();
    error NotOriginator();
    error WrongCore();
    error ForeignTarget(address target);
    error ActionFailed(uint256 index);
    error BadParams();

    constructor(
        address _timelockImplementation,
        address _registryImplementation,
        address _tokenImplementation,
        address _governorImplementation,
        ModuleProcessor _processor
    ) {
        timelockImplementation = _timelockImplementation;
        registryImplementation = _registryImplementation;
        tokenImplementation = _tokenImplementation;
        governorImplementation = _governorImplementation;
        processor = _processor;
    }

    function deploy(CoreParams calldata p, string[] calldata keys, string[] calldata values) external returns (Core memory core) {
        core = deployCore(p);
        finalize(core, new ModuleRef[](0), keys, values);
    }

    function deployCore(CoreParams calldata p) public returns (Core memory core) {
        if (p.initialMembers.length != p.initialAmounts.length || p.executionDelay > type(uint32).max) revert BadParams();
        // This factory holds the timelock's admin role, the Registry and the token until finalize
        core.timelock = Clones.clone(timelockImplementation);
        JurisdictionTimelock(payable(core.timelock)).initialize(p.executionDelay, new address[](0), new address[](0), address(this));
        core.registry = payable(Clones.clone(registryImplementation));
        Registry(core.registry).initialize(address(this), address(0));
        core.token = Clones.clone(tokenImplementation);
        RepToken(core.token).initialize(p.name, p.symbol, core.registry, core.timelock, p.initialMembers, p.initialAmounts);
        core.governor = Clones.clone(governorImplementation);
        HomebaseDAO(payable(core.governor)).initialize(IVotes(core.token), TimelockControllerUpgradeable(payable(core.timelock)),
            p.name, p.votingDelay, p.votingPeriod, p.proposalThreshold, p.quorumFraction, address(this),
            p.supermajorityBps == 0 ? DEFAULT_SUPERMAJORITY_BPS : p.supermajorityBps);
        Registry(core.registry).setJurisdictionAddress(core.token);

        Pending storage pend = _pending[core.registry];
        pend.originator = msg.sender;
        pend.core = core;
        pend.params = p;
        emit CoreDeployed(msg.sender, core.registry, core.timelock, core.token, core.governor);
    }

    /// @notice Records `keys`, attaches `modules` in order, then hands the core to its timelock.
    function finalize(Core memory core, ModuleRef[] memory modules, string[] calldata keys, string[] calldata values)
        public
    {
        Pending storage pend = _pending[core.registry];
        if (pend.originator == address(0)) revert NotPending();
        if (pend.originator != msg.sender) revert NotOriginator();
        if (!_same(pend.core, core)) revert WrongCore();
        Registry registry = Registry(core.registry);

        if (keys.length > 0) registry.batchEditRegistry(keys, values);
        for (uint256 i = 0; i < modules.length; i++) {
            (Core memory c, Prepared memory p) = processor.checkInstall(modules[i].setup, modules[i].id, core.registry);
            if (!_same(c, core)) revert WrongCore();
            for (uint256 k = 0; k < p.install.length; k++) {
                address target = p.install[k].target;
                if (target != core.token && target != core.registry && target != core.governor) revert ForeignTarget(target);
                (bool ok,) = target.call(p.install[k].data);
                if (!ok) revert ActionFailed(k);
            }
            registry.batchEditRegistry(p.registryKeys, p.registryValues);
            emit ModuleAttached(core.governor, modules[i].setup.moduleName(), address(modules[i].setup), modules[i].id);
        }

        IAdminToken(core.token).setAdmin(core.timelock);
        registry.transferOwnership(core.timelock);
        TimelockControllerUpgradeable timelock = TimelockControllerUpgradeable(payable(core.timelock));
        timelock.grantRole(timelock.PROPOSER_ROLE(), core.governor);
        timelock.grantRole(timelock.CANCELLER_ROLE(), core.governor);
        // Only through the governor (whose execute anyone may call), so its check at execution holds
        timelock.grantRole(timelock.EXECUTOR_ROLE(), core.governor);
        timelock.revokeRole(timelock.DEFAULT_ADMIN_ROLE(), address(this));

        CoreParams storage p_ = pend.params;
        emit NewDaoCreated(core.governor, core.token, p_.initialMembers, p_.initialAmounts, p_.name, p_.symbol,
            p_.description, p_.executionDelay, core.registry, keys, values);
        delete _pending[core.registry];
    }

    function pendingOf(address registry) external view returns (address originator, Core memory core) {
        return (_pending[registry].originator, _pending[registry].core);
    }

    function _same(Core memory a, Core memory b) private pure returns (bool) {
        return a.registry == b.registry && a.timelock == b.timelock && a.token == b.token && a.governor == b.governor;
    }
}
