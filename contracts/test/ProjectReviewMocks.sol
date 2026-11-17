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

interface IProjectSign {
    function signContract() external;
}

/// A contractor that re-enters signContract once, from the token's hook on its own stake transfer
contract ReentrantSigner is ITokensToSend {
    address public project;
    uint256 public depth;

    function setProject(address p, address token) external {
        project = p;
        IERC20(token).approve(p, type(uint256).max);
    }

    function sign() external {
        IProjectSign(project).signContract();
    }

    function tokensToSend() external {
        if (depth++ == 0) IProjectSign(project).signContract();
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
