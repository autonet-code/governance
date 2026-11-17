// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

/// Clones (EIP-1167) of an implementation, for deploy scripts and tests. On a public network use
/// cloneAndCall, which initializes the clone in the same transaction: a clone left uninitialized
/// can be initialized by anyone first.
contract CloneMaker {
    event Cloned(address instance);

    error CallFailed(bytes reason);

    /// A clone left for the caller to initialize (tests and local scripts, where msg.sender matters)
    function clone(address implementation) external returns (address instance) {
        instance = Clones.clone(implementation);
        emit Cloned(instance);
    }

    /// A clone, initialized with `data` in the same transaction
    function cloneAndCall(address implementation, bytes calldata data) external returns (address instance) {
        instance = Clones.clone(implementation);
        (bool ok, bytes memory reason) = instance.call(data);
        if (!ok) revert CallFailed(reason);
        emit Cloned(instance);
    }
}
