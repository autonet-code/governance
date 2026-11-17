// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "./IModuleSetup.sol";
import "./ModuleCatalog.sol";
import "@openzeppelin/contracts/utils/Strings.sol";

interface IProcRegistry {
    function owner() external view returns (address);
    function jurisdictionAddress() external view returns (address);
    function getRegistryValue(string memory key) external view returns (string memory);
    function getAllKeys() external view returns (string[] memory);
    function batchEditRegistry(string[] memory keys, string[] memory values) external;
}

interface IProcGovernor {
    function token() external view returns (address);
    function timelock() external view returns (address);
}

interface IProcTimelock {
    function hasRole(bytes32 role, address account) external view returns (bool);
}

interface IProcToken {
    function registryAddress() external view returns (address);
    function timelockAddress() external view returns (address);
}

/// @title ModuleProcessor
/// @notice Checks module installations and builds the proposal actions that attach or detach them
///         (Aragon OSx: PluginSetupProcessor, except that the jurisdiction's timelock executes the
///         actions itself, so the proposal shows voters every grant). Holds no state and no rights.
///
///         An installation can be attached only if its setup is published in the catalog, it was
///         prepared for this core, no installation of the same module is attached, and every
///         module it depends on is attached at the address it was wired to. It can be detached
///         only while no attached module depends on it. Every attach or detach proposal it builds
///         starts with a call back to requireAttachable or requireDetachable, so the checks hold when
///         the proposal executes, not only when it was built.
contract ModuleProcessor {
    using Strings for string;

    ModuleCatalog public immutable catalog;

    error NotPublished();
    error WrongCore();
    error NotAJurisdiction();
    error AlreadyAttached();
    error NotAttached();
    error MissingDependency(string name);
    error HasDependents(string name);

    constructor(ModuleCatalog _catalog) {
        catalog = _catalog;
    }

    /// @notice A live jurisdiction: Registry, Timelock, token and Governor point at each other. Each link
    ///         is read from a contract already bound, so none can be faked: the Timelock takes proposals
    ///         from the Governor, the Governor names the token, and the token (set once at creation)
    ///         names the Registry and the Timelock.
    function checkCore(Core memory c) public view {
        IProcRegistry r = IProcRegistry(c.registry);
        if (r.owner() != c.timelock || r.jurisdictionAddress() != c.token
            || IProcGovernor(c.governor).token() != c.token || IProcGovernor(c.governor).timelock() != c.timelock
            || !IProcTimelock(c.timelock).hasRole(keccak256("PROPOSER_ROLE"), c.governor)
            || IProcToken(c.token).registryAddress() != c.registry || IProcToken(c.token).timelockAddress() != c.timelock) {
            revert NotAJurisdiction();
        }
    }

    /// @notice Reverts unless the installation can be attached now. The first action of every attach
    ///         proposal: of two built for one module, the second to execute reverts.
    function requireAttachable(IModuleSetup setup, uint256 id) public view returns (Core memory c, Prepared memory p) {
        (c,) = setup.installationOf(id);
        checkCore(c);
        (, p) = checkInstall(setup, id, c.registry);
    }

    /// @notice Reverts unless the installation is the attached one and no attached module depends on
    ///         it. The first action of every detach proposal: a stale one can't clear a later
    ///         installation's entries.
    function requireDetachable(IModuleSetup setup, uint256 id) public view returns (Core memory c, Prepared memory p) {
        (c, p) = setup.installationOf(id);
        checkCore(c);
        IProcRegistry r = IProcRegistry(c.registry);
        string memory expected = string.concat(Strings.toHexString(address(setup)), ":", Strings.toString(id));
        if (!r.getRegistryValue(_marker(setup)).equal(expected)) revert NotAttached();
        _checkNoDependents(r, setup.moduleName(), p.module);
    }

    /// @notice Checks an installation against `registry`'s current entries and returns it.
    function checkInstall(IModuleSetup setup, uint256 id, address registry) public view returns (Core memory c, Prepared memory p) {
        if (!catalog.isPublished(address(setup))) revert NotPublished();
        (c, p) = setup.installationOf(id);
        if (c.registry != registry) revert WrongCore();
        if (bytes(IProcRegistry(registry).getRegistryValue(_marker(setup))).length != 0) revert AlreadyAttached();
        for (uint256 i = 0; i < p.dependencies.length; i++) {
            Dependency memory d = p.dependencies[i];
            (bool ok, address module) = attachedModule(registry, d.name);
            if (!ok || module != d.module) revert MissingDependency(d.name);
        }
    }

    /// @notice The main contract of the attached installation of module `name`, if any.
    function attachedModule(address registry, string memory name) public view returns (bool, address) {
        (bool ok, IModuleSetup setup, uint256 id) = _parse(IProcRegistry(registry).getRegistryValue(string.concat("modules.", name)));
        if (!ok) return (false, address(0));
        (Core memory c, Prepared memory p) = setup.installationOf(id);
        if (c.registry != registry) return (false, address(0));
        return (true, p.module);
    }

    function installCalls(IModuleSetup setup, uint256 id)
        external
        view
        returns (address[] memory targets, uint256[] memory values, bytes[] memory calldatas)
    {
        (Core memory c, Prepared memory p) = requireAttachable(setup, id);
        return _calls(c, abi.encodeCall(this.requireAttachable, (setup, id)), p.install, p.registryKeys, p.registryValues);
    }

    /// @notice Revokes the installation's rights and clears its Registry entries.
    function uninstallCalls(IModuleSetup setup, uint256 id)
        external
        view
        returns (address[] memory targets, uint256[] memory values, bytes[] memory calldatas)
    {
        (Core memory c, Prepared memory p) = requireDetachable(setup, id);
        return _calls(c, abi.encodeCall(this.requireDetachable, (setup, id)), p.uninstall, p.registryKeys,
            new string[](p.registryKeys.length));
    }

    function _checkNoDependents(IProcRegistry r, string memory name, address module) private view {
        string[] memory keys = r.getAllKeys();
        for (uint256 i = 0; i < keys.length; i++) {
            if (!_startsWith(keys[i], "modules.")) continue;
            (bool ok, IModuleSetup s, uint256 id) = _parse(r.getRegistryValue(keys[i]));
            if (!ok) continue;
            (, Prepared memory p) = s.installationOf(id);
            for (uint256 j = 0; j < p.dependencies.length; j++) {
                if (p.dependencies[j].name.equal(name) && p.dependencies[j].module == module) {
                    revert HasDependents(s.moduleName());
                }
            }
        }
    }

    /// @dev The guard (a call back to this contract), the module's actions, then its Registry entries
    function _calls(Core memory c, bytes memory guard, Action[] memory actions, string[] memory keys, string[] memory vals)
        private
        view
        returns (address[] memory targets, uint256[] memory values, bytes[] memory calldatas)
    {
        uint256 n = actions.length + 2;
        targets = new address[](n);
        values = new uint256[](n);
        calldatas = new bytes[](n);
        (targets[0], calldatas[0]) = (address(this), guard);
        for (uint256 i = 0; i < actions.length; i++) {
            targets[i + 1] = actions[i].target;
            calldatas[i + 1] = actions[i].data;
        }
        targets[n - 1] = c.registry;
        calldatas[n - 1] = abi.encodeCall(IProcRegistry.batchEditRegistry, (keys, vals));
    }

    function _marker(IModuleSetup setup) private view returns (string memory) {
        return string.concat("modules.", setup.moduleName());
    }

    /// @dev "<setup>:<id>"
    function _parse(string memory v) private pure returns (bool, IModuleSetup, uint256) {
        bytes memory b = bytes(v);
        if (b.length < 44 || b[42] != ":") return (false, IModuleSetup(address(0)), 0);
        (bool okA, address a) = Strings.tryParseAddress(v, 0, 42);
        (bool okI, uint256 id) = Strings.tryParseUint(v, 43, b.length);
        return (okA && okI, IModuleSetup(a), id);
    }

    function _startsWith(string memory s, string memory prefix) private pure returns (bool) {
        bytes memory a = bytes(s);
        bytes memory p = bytes(prefix);
        if (a.length < p.length) return false;
        for (uint256 i = 0; i < p.length; i++) {
            if (a[i] != p[i]) return false;
        }
        return true;
    }
}
