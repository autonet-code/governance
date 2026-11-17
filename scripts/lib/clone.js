// A clone (EIP-1167) of contract `name`, initialized with `args` in the same transaction through a
// CloneMaker, so no one can initialize it first. IMPL_ADDR / CLONE_MAKER_ADDR reuse deployed ones.
async function deployInitializedClone(ethers, name, args, { impl, maker } = {}) {
    const Impl = await ethers.getContractFactory(name);
    if (!impl) {
        const c = await Impl.deploy();
        await c.waitForDeployment();
        impl = await c.getAddress();
        console.log(`${name} implementation:`, impl);
    }
    const m = maker
        ? await ethers.getContractAt("CloneMaker", maker)
        : await (await ethers.getContractFactory("CloneMaker")).deploy();
    await m.waitForDeployment();
    const r = await (await m.cloneAndCall(impl, Impl.interface.encodeFunctionData("initialize", args))).wait();
    const instance = r.logs.map((l) => { try { return m.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "Cloned").args.instance;
    return ethers.getContractAt(name, instance);
}

module.exports = { deployInitializedClone };
