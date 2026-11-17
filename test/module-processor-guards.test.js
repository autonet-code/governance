const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createJurisdiction, prepare, govern, REP } = require("./helpers/jurisdiction");

// The processor's checks hold when an attach or detach proposal executes (its first action calls back
// requireAttachable or requireDetachable), and a core's governor must be the one its timelock obeys.
describe("Module processor guards", function () {
    let a, x;

    before(async function () {
        [, a, x] = await ethers.getSigners();
    });

    async function dao() {
        const j = await createJurisdiction(a, { members: [a.address], amounts: [REP(1000)], votingPeriod: 60 });
        await j.rep.connect(a).delegate(a.address);
        await time.increase(1);
        return j;
    }

    it("of two attach proposals for one module, the second to execute reverts, and the first stays detachable", async function () {
        const j = await dao();
        const one = await prepare(j.s, a, j.core, "economy");
        const two = await prepare(j.s, a, j.core, "economy");
        const setup = await one.setup.getAddress();
        const p1 = await j.s.processor.installCalls(setup, one.id);
        const p2 = await j.s.processor.installCalls(setup, two.id);
        expect(p1[0][0]).to.equal(await j.s.processor.getAddress());
        await govern(j.dao, a, p1, "Attach one");
        await expect(govern(j.dao, a, p2, "Attach two")).to.be.reverted;
        expect(await j.rep.minters(two.prepared.helpers[0])).to.equal(false);

        await govern(j.dao, a, await j.s.processor.uninstallCalls(setup, one.id), "Detach one");
        expect(await j.rep.minters(one.prepared.helpers[0])).to.equal(false);
    });

    it("a stale detach proposal can't clear a later installation's entries", async function () {
        const j = await dao();
        const one = await prepare(j.s, a, j.core, "economy");
        const setup = await one.setup.getAddress();
        await govern(j.dao, a, await j.s.processor.installCalls(setup, one.id), "Attach one");
        const detach1 = await j.s.processor.uninstallCalls(setup, one.id);
        const again = await j.s.processor.uninstallCalls(setup, one.id);
        await govern(j.dao, a, detach1, "Detach one");
        const two = await prepare(j.s, a, j.core, "economy");
        await govern(j.dao, a, await j.s.processor.installCalls(setup, two.id), "Attach two");
        await expect(govern(j.dao, a, again, "Detach one again")).to.be.reverted;
        expect(await j.registry.getRegistryValue("modules.economy")).to.equal(`${setup.toLowerCase()}:${two.id}`);
    });

    it("an installation prepared for a fake governor is refused", async function () {
        const j = await dao();
        const fake = await (await ethers.getContractFactory("FakeGovernor")).deploy(j.core.token, j.core.timelock);
        const core = { ...j.core, governor: await fake.getAddress() };
        const inst = await prepare(j.s, x, core, "autonet");
        await expect(j.s.processor.installCalls(await inst.setup.getAddress(), inst.id))
            .to.be.revertedWithCustomError(j.s.processor, "NotAJurisdiction");
        await expect(j.s.processor.checkCore(core)).to.be.revertedWithCustomError(j.s.processor, "NotAJurisdiction");
        await j.s.processor.checkCore(j.core);
    });
});
