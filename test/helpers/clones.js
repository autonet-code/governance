// The core contracts (HomebaseDAO, RepToken, Registry, JurisdictionTimelock) are implementations that
// DAOs clone; a test that needs one on its own deploys a clone and initializes it from the signer, as
// the constructor used to run: deployClone("RepToken", name, symbol, ...) takes the old constructor's
// arguments, and msg.sender in initialize is the signer, as it was in the constructor.
const { ethers } = require("hardhat");

async function deployClone(name, ...args) {
    let signer;
    if (args.length && args[args.length - 1] && args[args.length - 1].signer) signer = args.pop().signer;
    const impl = await (await ethers.getContractFactory(name)).deploy();
    const maker = await (await ethers.getContractFactory("CloneMaker")).deploy();
    const r = await (await maker.clone(await impl.getAddress())).wait();
    const instance = r.logs.map((l) => { try { return maker.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "Cloned").args.instance;
    const c = await ethers.getContractAt(name, instance, signer);
    await (await c.initialize(...args)).wait();
    return c;
}

/// The address deployClone's next clone gets when `from` (the default signer) deploys it: the cloner
/// is from's contract after the implementation, and the clone is the cloner's first contract
async function predictClone(from) {
    const nonce = await ethers.provider.getTransactionCount(from);
    const maker = ethers.getCreateAddress({ from, nonce: nonce + 1 });
    return ethers.getCreateAddress({ from: maker, nonce: 1 });
}

module.exports = { deployClone, predictClone };
