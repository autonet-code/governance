// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TimelockControllerUpgradeable} from "@openzeppelin/contracts-upgradeable/governance/TimelockControllerUpgradeable.sol";

/// A DAO's timelock: OpenZeppelin's TimelockController, deployed once as an implementation that every
/// DAO clones (EIP-1167) and initializes in the JurisdictionFactory's transaction.
contract JurisdictionTimelock is TimelockControllerUpgradeable {
    /// The implementation can't be initialized: only its clones are
    constructor() {
        _disableInitializers();
    }
}
