const { expect } = require("chai");
const { ethers } = require("hardhat");

const { autonet } = require("./helpers/autonet");
const { createJurisdiction, suite, REP } = require("./helpers/jurisdiction");

// The autonet module, attached at origination the way the werule wizard does it: the core, then
// autonet, with no Economy needed. Everything is live at genesis.
describe("AutonetSetup", function () {
    let deployer, launcher, member, buyer, provider;
    let s;
    const CHARTER = '{"axes":[{"id":"correctness","thesis":"Works."},{"id":"simplicity","thesis":"Small."}]}';

    before(async function () {
        [deployer, launcher, member, buyer, provider] = await ethers.getSigners();
        s = await suite();
    });

    async function launch(from, usdc) {
        const parityKey = `jurisdiction.parity.${(await usdc.getAddress()).toLowerCase()}`;
        const j = await createJurisdiction(from, {
            members: [member.address], amounts: [REP(1000)],
            modules: [["autonet", { substrate: { challengeWindow: 3600, charter: CHARTER, epochRules: "2", serviceFeeBps: 250, feeTreasuryBps: 5000 } }]],
            keys: [parityKey], values: [(10n ** 30n).toString()],
        });
        return { j, d: await s.setups.autonet.deploymentOf(j.installs.autonet.id) };
    }

    it("launches a jurisdiction's whole Autonet layer, wired and live at genesis", async function () {
        const usdc = await (await ethers.getContractFactory("TestERC20")).deploy("USD Coin", "USDC", 6, 0);
        const { j, d } = await launch(launcher, usdc);

        const substrate = autonet("Substrate", deployer).attach(d.substrate);
        expect([await substrate.serviceFeeBps(), await substrate.feeTreasuryBps()]).to.deep.equal([250n, 5000n]);
        expect(await substrate.treasury()).to.equal(j.core.registry);
        expect(await substrate.registry()).to.equal(j.core.registry);
        expect(await substrate.governor()).to.equal(j.core.timelock);
        // Epoch anchors are single-choice elections: the election anchors, and the governor counts its options
        expect(await substrate.anchorer()).to.equal(d.anchorElection);
        expect(await j.dao.optionSources(d.anchorElection)).to.equal(true);
        const election = autonet("AnchorElection", deployer).attach(d.anchorElection);
        expect(await election.substrate()).to.equal(d.substrate);
        expect(await election.governor()).to.equal(j.core.governor);
        expect(await election.repToken()).to.equal(j.core.token);
        expect(await j.registry.getRegistryValue("jurisdiction.autonet.anchor_election")).to.equal(d.anchorElection.toLowerCase());

        expect(await j.rep.minters(d.repClaim)).to.equal(true);
        expect(await j.rep.slashers(d.toolBond)).to.equal(true);
        expect(await j.rep.admin()).to.equal(j.core.timelock);

        // The charter is a registry entry the DAO changes by proposal
        expect(await j.registry.getRegistryValue("jurisdiction.autonet.charter")).to.equal(CHARTER);
        expect(await j.registry.getRegistryValue("jurisdiction.autonet.epoch_rules")).to.equal("2");

        const bond = await ethers.getContractAt("ToolBond", d.toolBond);
        expect(await bond.reviewerShareBps()).to.equal(4000n);
        expect(await bond.registry()).to.equal(j.core.registry);
        expect(await bond.timelock()).to.equal(j.core.timelock);
        // A DAO clear's refunds: the timelock owns the treasury and administers the RepToken
        expect(await j.registry.owner()).to.equal(j.core.timelock);
        expect(await (await ethers.getContractAt("RepToken", j.core.token)).admin()).to.equal(j.core.timelock);

        expect(await j.registry.getRegistryValue("jurisdiction.autonet.substrate")).to.equal(d.substrate.toLowerCase());
        expect(await j.registry.getRegistryValue("jurisdiction.autonet.economy")).to.equal("");
        expect(await j.registry.getRegistryValue("modules.autonet"))
            .to.equal(`${(await s.setups.autonet.getAddress()).toLowerCase()}:${j.installs.autonet.id}`);

        expect(await j.registry.getRegistryValue("jurisdiction.autonet.vault")).to.equal("");

        // Services are paid in the index's tokens straight away: the provider gets the net, and the
        // fee is split between the treasury and the tool pool
        const U = await usdc.getAddress();
        expect(await substrate["valueOf(address,uint256)"](U, 1_000_000)).to.equal(1_000_000n);
        await usdc.mint(buyer.address, 1_000_000);
        await usdc.connect(buyer).approve(d.substrate, 1_000_000);
        await substrate.connect(buyer).payForService(U, provider.address, 1_000_000, ethers.id("req"));
        expect(await usdc.balanceOf(provider.address)).to.equal(975_000n);
        expect(await substrate.treasuryOwed(U)).to.equal(12_500n);
        expect(await substrate.toolShareTotal(U)).to.equal(12_500n);
    });

    it("a second launch from the same setup wires its own Substrate and election", async function () {
        const usdc = await (await ethers.getContractFactory("TestERC20")).deploy("USD Coin", "USDC", 6, 0);
        const first = await launch(launcher, usdc);
        const { d } = await launch(deployer, usdc);
        expect(d.substrate).to.not.equal(first.d.substrate);
        expect(await autonet("Substrate", deployer).attach(d.substrate).anchorer()).to.equal(d.anchorElection);
        expect(await s.setups.autonet.installations()).to.be.greaterThan(1n);
    });

    it("records no charter when none is given, and rejects unknown installations", async function () {
        const j = await createJurisdiction(launcher, { members: [member.address], amounts: [REP(1000)], modules: ["autonet"] });
        expect(await j.registry.getRegistryValue("jurisdiction.autonet.charter")).to.equal("");
        expect(await j.registry.getRegistryValue("jurisdiction.autonet.substrate")).to.not.equal("");
        await expect(s.setups.autonet.installationOf(999)).to.be.revertedWithCustomError(s.setups.autonet, "UnknownInstallation");
    });
});
