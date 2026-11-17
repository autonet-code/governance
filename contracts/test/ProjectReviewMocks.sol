// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// A project party (author, arbiter) that forwards any call and can switch to refusing payments
contract RejectingParty {
    bool public reject;

    function setReject(bool r) external {
        reject = r;
    }

    function exec(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    receive() external payable {
        require(!reject, "refused");
    }
}

interface ITokensToSend {
    function tokensToSend() external;
}

/// An ERC20 that calls a hook on the sender before moving its tokens, as ERC777 does (tokensToSend)
contract HookToken is ERC20 {
    constructor() ERC20("Hook", "HOOK") {}

    function mint(address to, uint256 v) external {
        _mint(to, v);
    }

    function transferFrom(address from, address to, uint256 v) public override returns (bool) {
        if (from.code.length > 0) ITokensToSend(from).tokensToSend();
        return super.transferFrom(from, to, v);
    }
}

/// A project party (a backer or the contractor) that calls the project again, once, from the token's
/// hook on its own transfer
contract ReentrantParty is ITokensToSend {
    address public project;
    bytes public again;
    uint256 public depth;

    function arm(address p, address token, bytes calldata data) external {
        project = p;
        again = data;
        depth = 0;
        IERC20(token).approve(p, type(uint256).max);
    }

    function exec(bytes calldata data) external {
        _call(data);
    }

    function tokensToSend() external {
        if (again.length > 0 && depth++ == 0) _call(again);
    }

    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = project.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// Burns 1% of every transfer
contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("Fee", "FEE") {}

    function mint(address to, uint256 v) external {
        _mint(to, v);
    }

    function _update(address from, address to, uint256 v) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = v / 100;
            super._update(from, address(0), fee);
            v -= fee;
        }
        super._update(from, to, v);
    }
}

/// Reverts on a zero-value transfer, as some tokens do
contract ZeroRevertToken is ERC20 {
    constructor() ERC20("Zero", "ZERO") {}

    function mint(address to, uint256 v) external {
        _mint(to, v);
    }

    function _update(address from, address to, uint256 v) internal override {
        require(v > 0 || from == address(0) || to == address(0), "zero transfer");
        super._update(from, to, v);
    }
}

/// Refuses transfers to the addresses on its blocklist, as some stablecoins do
contract BlocklistToken is ERC20 {
    mapping(address => bool) public blocked;

    constructor() ERC20("Block", "BLOCK") {}

    function mint(address to, uint256 v) external {
        _mint(to, v);
    }

    function setBlocked(address who, bool b) external {
        blocked[who] = b;
    }

    function _update(address from, address to, uint256 v) internal override {
        require(!blocked[to], "blocked");
        super._update(from, to, v);
    }
}
