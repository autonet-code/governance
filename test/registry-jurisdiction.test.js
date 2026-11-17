const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createJurisdiction, govern, REP } = require("./helpers/jurisdiction");

// The Registry's jurisdiction (the RepToken) earmarks and pays out reward epochs, which no proposal can
// take back; the factory sets it once at creation and no vote can repoint it.
describe("Registry jurisdiction address", function () {
    let a, b, x;

    before(async function () {
        [, a, b, x] = await ethers.getSigners();
    });

    it("is set once: a majority can't repoint it to take a reward epoch's earmark", async function () {
        const j = await createJurisdiction(a, { members: [a.address, b.address], amounts: [REP(600), REP(400)], votingPeriod: 60 });
        for (const m of [a, b]) await j.rep.connect(m).delegate(m.address);
        await a.sendTransaction({ to: j.core.registry, value: ethers.parseEther("10") });
        await time.increase(1);
        expect(await j.registry.jurisdictionAddress()).to.equal(j.core.token);
        const NATIVE = await j.registry.NATIVE_TOKEN();
        await govern(j.dao, a, [[j.core.token], [0n], [j.rep.interface.encodeFunctionData("startPassiveEpoch", [ethers.parseEther("10"), NATIVE])]], "Rewards");
        const purpose = (await j.registry.queryFilter(j.registry.filters.FundsEarmarked())).at(-1).args.purpose;
        expect(await j.registry.rewardEarmark(purpose)).to.equal(true);

        const call = [[j.core.registry], [0n], [j.registry.interface.encodeFunctionData("setJurisdictionAddress", [x.address])]];
        await expect(govern(j.dao, a, call, "Repoint")).to.be.revertedWith("Registry: jurisdiction already set");
        expect(await j.registry.jurisdictionAddress()).to.equal(j.core.token);
        await expect(j.registry.connect(x).disburseEarmarked(x.address, ethers.parseEther("10"), purpose, NATIVE))
            .to.be.revertedWith("Registry: Caller is not the Jurisdiction");
        expect(await j.registry.earmarkedFunds(purpose)).to.equal(ethers.parseEther("10"));
    });
});
