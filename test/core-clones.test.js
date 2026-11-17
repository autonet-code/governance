const { expect } = require("chai");
const { ethers } = require("hardhat");
const { suite, coreParams, createJurisdiction, govern, REP } = require("./helpers/jurisdiction");
const { autonet } = require("./helpers/autonet");
const { AUTONET_IMPLS } = require("../scripts/lib/modules");

// Every DAO's timelock, Registry, token and governor are clones (EIP-1167) of implementations deployed
// once with the suite, initialized by the JurisdictionFactory in the transaction that creates them.
describe("Core clones", function () {
    let deployer, m1, outsider, s;

    before(async function () {
        [deployer, m1, outsider] = await ethers.getSigners();
        s = await suite();
    });

    const coreContracts = (core) => Promise.all([
        ethers.getContractAt("JurisdictionTimelock", core.timelock),
        ethers.getContractAt("Registry", core.registry),
        ethers.getContractAt("RepToken", core.token),
        ethers.getContractAt("HomebaseDAO", core.governor),
    ]);

    it("the implementations can't be initialized", async function () {
        const a = outsider.address;
        await expect(s.timelockImplementation.connect(outsider).initialize(0, [], [], a))
            .to.be.revertedWithCustomError(s.timelockImplementation, "InvalidInitialization");
        await expect(s.registryImplementation.connect(outsider).initialize(a, a))
            .to.be.revertedWithCustomError(s.registryImplementation, "InvalidInitialization");
        await expect(s.tokenImplementation.connect(outsider).initialize("X", "X", a, a, [a], [1]))
            .to.be.revertedWithCustomError(s.tokenImplementation, "InvalidInitialization");
        await expect(s.governorImplementation.connect(outsider).initialize(a, a, "X", 0, 1, 1, 4, a, 6667))
            .to.be.revertedWithCustomError(s.governorImplementation, "InvalidInitialization");
    });

    it("a DAO's contracts are small proxies, and none can be initialized again", async function () {
        const j = await createJurisdiction(m1, { members: [m1.address], amounts: [REP(10)] });
        const [timelock, registry, token, governor] = await coreContracts(j.core);
        for (const c of [timelock, registry, token, governor]) {
            expect((await ethers.provider.getCode(await c.getAddress())).length).to.equal(2 + 45 * 2); // EIP-1167
        }
        const a = outsider.address;
        await expect(timelock.connect(outsider).initialize(0, [a], [a], a)).to.be.revertedWithCustomError(timelock, "InvalidInitialization");
        await expect(registry.connect(outsider).initialize(a, a)).to.be.revertedWithCustomError(registry, "InvalidInitialization");
        await expect(token.connect(outsider).initialize("X", "X", a, a, [a], [REP(1000)])).to.be.revertedWithCustomError(token, "InvalidInitialization");
        await expect(governor.connect(outsider).initialize(a, a, "X", 0, 1, 1, 4, a, 6667)).to.be.revertedWithCustomError(governor, "InvalidInitialization");
    });

    it("a pending core is set up as the old constructors set it up, and held by the factory", async function () {
        const p = coreParams({ name: "Clone Check", symbol: "CLN", members: [m1.address], amounts: [REP(7)],
            votingDelay: 2, votingPeriod: 30, proposalThreshold: REP(1), quorumFraction: 9, executionDelay: 120 });
        const core = await s.jurisdictionFactory.connect(m1).deployCore.staticCall(p);
        await (await s.jurisdictionFactory.connect(m1).deployCore(p)).wait();
        const [timelock, registry, token, governor] = await coreContracts(core);
        const factory = await s.jurisdictionFactory.getAddress();

        expect(await timelock.getMinDelay()).to.equal(120n);
        expect(await timelock.hasRole(await timelock.DEFAULT_ADMIN_ROLE(), factory)).to.equal(true);
        expect(await timelock.hasRole(await timelock.DEFAULT_ADMIN_ROLE(), core.timelock)).to.equal(true);

        expect(await registry.owner()).to.equal(factory);
        expect(await registry.wrapper()).to.equal(ethers.ZeroAddress);
        expect(await registry.windowDuration()).to.equal(7n * 24n * 3600n);
        expect(await registry.jurisdictionAddress()).to.equal(core.token);

        expect(await token.name()).to.equal("Clone Check");
        expect(await token.symbol()).to.equal("CLN");
        expect(await token.admin()).to.equal(factory);
        expect(await token.registryAddress()).to.equal(core.registry);
        expect(await token.timelockAddress()).to.equal(core.timelock);
        expect(await token.delegateBarBps()).to.equal(100n);
        expect(await token.balanceOf(m1.address)).to.equal(REP(7));
        expect(await token.totalSupply()).to.equal(REP(7));

        expect(await governor.name()).to.equal("Clone Check");
        expect(await governor.token()).to.equal(core.token);
        expect(await governor.timelock()).to.equal(core.timelock);
        expect(await governor.launcher()).to.equal(factory);
        expect(await governor.votingDelay()).to.equal(120n);
        expect(await governor.votingPeriod()).to.equal(1800n);
        expect(await governor.proposalThreshold()).to.equal(REP(1));
        expect(await governor["quorumNumerator()"]()).to.equal(9n);
        expect(await governor.supermajorityBps()).to.equal(6667n);
    });

    it("two DAOs share implementations but no state", async function () {
        const a = await createJurisdiction(m1, { name: "A", symbol: "A", members: [m1.address], amounts: [REP(1)] });
        const b = await createJurisdiction(m1, { name: "B", symbol: "B", members: [outsider.address], amounts: [REP(2)] });
        expect(await a.rep.name()).to.equal("A");
        expect(await b.rep.name()).to.equal("B");
        expect(await a.rep.balanceOf(outsider.address)).to.equal(0n);
        expect(await b.rep.balanceOf(outsider.address)).to.equal(REP(2));
        expect(await a.dao.timelock()).to.equal(a.core.timelock);
        expect(await b.dao.timelock()).to.equal(b.core.timelock);
        expect(a.core.timelock).to.not.equal(b.core.timelock);
    });

    it("the module implementations can't be initialized, and a module's clones can't be initialized again", async function () {
        const at = (name, addr) => ethers.getContractAt(name, addr, outsider);
        const a = outsider.address;
        const cc = [1, 5000, 1, 1, 0, 0, 1];
        const tb = [1, 1, 0, 0, 0, 0];
        const impls = [
            [await at("Economy", await s.setups.economy.economyImpl()), (c) => c.initialize(0)],
            [await at("EconomyRepClaim", await s.setups.economy.claimImpl()), (c) => c.initialize(a, a, a)],
            [await at("ContentCourt", await s.setups.content_court.courtImpl()), (c) => c.initialize(a, a, a, a, cc)],
            [await at("ToolBond", await s.setups.autonet.toolBondImpl()), (c) => c.initialize(a, a, a, a, tb)],
            [await at("AutonetVault", await s.setups.autonet.vaultImpl()), (c) => c.initialize(a, a, a)],
            [await at("AutonetRepClaim", await s.setups.autonet.repClaimImpl()), (c) => c.initialize(a, a, [], [])],
        ];
        for (const [c, init] of impls) await expect(init(c)).to.be.revertedWithCustomError(c, "InvalidInitialization");

        const j = await createJurisdiction(m1, { members: [m1.address], amounts: [REP(10)], modules: ["economy", "content_court", "autonet"] });
        const d = await s.setups.autonet.deploymentOf(j.installs.autonet.id);
        const clones = [
            [await at("Economy", j.installs.economy.module), (c) => c.initialize(0)],
            [await at("EconomyRepClaim", j.installs.economy.prepared.helpers[0]), (c) => c.initialize(a, a, a)],
            [await at("ContentCourt", j.installs.content_court.module), (c) => c.initialize(a, a, a, a, cc)],
            [await at("ToolBond", d.toolBond), (c) => c.initialize(a, a, a, a, tb)],
            [await at("AutonetVault", d.vault), (c) => c.initialize(a, a, a)],
            [await at("AutonetRepClaim", d.repClaim), (c) => c.initialize(a, a, [], [])],
        ];
        for (const [c, init] of clones) {
            expect((await ethers.provider.getCode(await c.getAddress())).length).to.equal(2 + 45 * 2);
            await expect(init(c)).to.be.revertedWithCustomError(c, "InvalidInitialization");
        }
        // Wired to this jurisdiction, as the old constructors wired them
        expect(await clones[0][0].timelockAddress()).to.equal(j.core.timelock);
        expect(await clones[1][0].repToken()).to.equal(j.core.token);
        expect(await clones[2][0].rep()).to.equal(j.core.token);
        expect(await clones[2][0].treasury()).to.equal(j.core.registry);
        expect(await clones[3][0].timelock()).to.equal(j.core.timelock);
        expect(await clones[4][0].registryAddress()).to.equal(j.core.registry);
        expect(await clones[5][0].repToken()).to.equal(j.core.token);
    });

    describe("Autonet: the Substrate is an upgradeable proxy, the rest are clones", function () {
        const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"; // ERC-1967
        const implOf = async (addr) => ethers.getAddress("0x" + (await ethers.provider.getStorage(addr, IMPL_SLOT)).slice(-40));
        const sub = (addr, signer = ethers.provider) => new ethers.Contract(addr, require("./fixtures/autonet/Substrate.json").abi, signer);
        let j, d, setup;

        before(async function () {
            j = await createJurisdiction(m1, { members: [m1.address], amounts: [REP(10)], votingPeriod: 60, modules: ["autonet"] });
            await j.rep.connect(m1).delegate(m1.address);
            setup = s.setups.autonet;
            d = await setup.deploymentOf(j.installs.autonet.id);
        });

        it("the Substrate proxies to the suite's implementation, set up for this jurisdiction", async function () {
            expect(await implOf(d.substrate)).to.equal(await setup.substrateImpl());
            const substrate = sub(d.substrate);
            expect(await substrate.governor()).to.equal(j.core.timelock);
            expect(await substrate.treasury()).to.equal(j.core.registry);
            expect(await substrate.vaultMinter()).to.equal(d.vault);
            expect(await substrate.anchorer()).to.equal(d.anchorElection);
            expect(await substrate.name()).to.equal(`${await j.dao.name()} ATN`);
        });

        it("no implementation can be initialized, nor any of a launch's contracts again", async function () {
            const a = outsider.address;
            const init = {
                Substrate: (c) => c.initialize(a, a, a, a, ethers.ZeroHash, "X", "X", 50, 0),
                AnchorElection: (c) => c.initialize(a, a, a),
                ServiceRegistry: (c) => c.initialize(a),
                PaymentChannel: (c) => c.initialize(a, 1),
            };
            const at = (name, addr) => new ethers.Contract(addr, require(`./fixtures/autonet/${name}.json`).abi, outsider);
            const pairs = [["Substrate", await setup.substrateImpl(), d.substrate],
                ["AnchorElection", await setup.anchorElectionImpl(), d.anchorElection],
                ["ServiceRegistry", await setup.serviceRegistryImpl(), d.serviceRegistry],
                ["PaymentChannel", await setup.paymentChannelImpl(), d.paymentChannel]];
            for (const [name, impl, instance] of pairs) {
                await expect(init[name](at(name, impl)), `${name} implementation`).to.be.reverted;
                await expect(init[name](at(name, instance)), name).to.be.reverted;
                if (name !== "Substrate") expect((await ethers.provider.getCode(instance)).length, name).to.equal(2 + 45 * 2);
            }
        });

        it("only the timelock upgrades it, by a constitutional proposal, and ATN keeps its address and state", async function () {
            const next = await (await autonet("Substrate", deployer).deploy(...AUTONET_IMPLS[0][1])).getAddress();
            await expect(sub(d.substrate, outsider).upgradeToAndCall(next, "0x")).to.be.reverted;
            const name = await sub(d.substrate).name();
            const call = [[d.substrate], [0n], [sub(d.substrate).interface.encodeFunctionData("upgradeToAndCall", [next, "0x"])]];
            const id = await govern(j.dao, m1, call, "Upgrade the Substrate");
            expect(await j.dao.proposalSupermajority(id)).to.equal(6667n);
            expect(await implOf(d.substrate)).to.equal(next);
            expect(await sub(d.substrate).name()).to.equal(name);
            expect(await sub(d.substrate).governor()).to.equal(j.core.timelock);
        });
    });

    it("an execution delay beyond uint32 is rejected rather than truncated", async function () {
        const p = coreParams({ members: [m1.address], amounts: [REP(1)], executionDelay: 2n ** 32n + 60n });
        await expect(s.jurisdictionFactory.deployCore(p)).to.be.revertedWithCustomError(s.jurisdictionFactory, "BadParams");
    });
});
