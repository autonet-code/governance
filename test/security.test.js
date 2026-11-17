const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployClone } = require("./helpers/clones");
const P = require("./helpers/projects");

// Regression tests for the factory hijack and zero-cost REP farming fixed in Oct 2026, carried over
// to JurisdictionFactory and the economy module.
describe("Security", function () {
    describe("JurisdictionFactory deployment binding", function () {
        let victim, attacker, member;
        const { suite, coreParams, prepare, createJurisdiction } = require("./helpers/jurisdiction");

        beforeEach(async function () {
            [victim, attacker, member] = await ethers.getSigners();
        });

        it("rejects finalizing someone else's core, or a core with a rogue governor", async function () {
            const f = (await suite()).jurisdictionFactory;
            const p = coreParams({ members: [member.address], amounts: [ethers.parseEther("100")] });
            const core = await f.connect(victim).deployCore.staticCall(p);
            await f.connect(victim).deployCore(p);
            const c = { registry: core.registry, timelock: core.timelock, token: core.token, governor: core.governor };
            const rogue = await f.connect(attacker).deployCore.staticCall(p);
            await f.connect(attacker).deployCore(p);

            await expect(f.connect(attacker).finalize(c, [], [], [])).to.be.revertedWithCustomError(f, "NotOriginator");
            await expect(f.connect(victim).finalize({ ...c, governor: rogue.governor }, [], [], []))
                .to.be.revertedWithCustomError(f, "WrongCore");

            await f.connect(victim).finalize(c, [], [], []);
            const tl = await ethers.getContractAt("JurisdictionTimelock", c.timelock);
            expect(await tl.hasRole(await tl.PROPOSER_ROLE(), c.governor)).to.be.true;
            expect(await tl.hasRole(await tl.PROPOSER_ROLE(), rogue.governor)).to.be.false;
        });

        it("hands a prepared economy to the timelock in the same transaction", async function () {
            const s = await suite();
            const f = s.jurisdictionFactory;
            const core = await f.connect(victim).deployCore.staticCall(coreParams());
            await f.connect(victim).deployCore(coreParams());
            const c = { registry: core.registry, timelock: core.timelock, token: core.token, governor: core.governor };
            const { module } = await prepare(s, victim, c, "economy");
            const econ = await ethers.getContractAt("Economy", module);
            expect(await econ.timelockAddress()).to.equal(c.timelock);
            await expect(econ.connect(attacker).setImplementations(attacker.address, attacker.address))
                .to.be.revertedWith("Protected");
            await expect(econ.connect(attacker).setDaoAddresses(
                attacker.address, attacker.address, attacker.address, attacker.address
            )).to.be.revertedWith("DAO addresses can only be set once.");
        });

        it("keeps the court's appeal window at least a full proposal lifecycle plus two days", async function () {
            const j = await createJurisdiction(victim, {
                members: [member.address], amounts: [ethers.parseEther("100")],
                votingDelay: 1, votingPeriod: 5, proposalThreshold: ethers.parseEther("1"), executionDelay: 60,
                modules: ["economy", "content_court", "autonet"],
            });
            const lifecycle = (await j.dao.votingDelay()) + (await j.dao.votingPeriod()) + (await j.timelock.getMinDelay());
            expect(await j.economy.proposalLifecycle()).to.equal(lifecycle);
            // Verdicts can't hold for a DAO proposal, so their window fits one (appealPeriod is 120 s here);
            // projects hold instead
            const court = await ethers.getContractAt("ContentCourt", j.installs.content_court.module);
            expect(await court.appealWindow()).to.equal(lifecycle + 2n * 86400n);
        });

        it("bounds the author and arbitration fees", async function () {
            const econ = await deployClone("Economy", 500);
            await expect(econ.setAuthorFee(2501)).to.be.revertedWith("Author fee too high");
            await expect(econ.setArbitrationFee(2501)).to.be.revertedWith("Arbitration fee too high");
            await econ.setAuthorFee(2500);
            await econ.setArbitrationFee(2500);
            await expect(deployClone("Economy", 2501)).to.be.revertedWith("Arbitration fee too high");
        });
    });

    describe("Reputation farming", function () {
        const PLATFORM_FEE_BPS = 100n; // the floor
        const AUTHOR_FEE_BPS = 100n;
        let deployer, timelock, alice, aliceAlt;
        let economy, registry, repToken, testToken, claim;

        beforeEach(async function () {
            [deployer, timelock, alice, aliceAlt] = await ethers.getSigners();

            registry = await deployClone("Registry", timelock.address, deployer.address);
            const nativeImpl = await (await ethers.getContractFactory("NativeProject")).deploy();
            const erc20Impl = await (await ethers.getContractFactory("ERC20Project")).deploy();
            economy = await deployClone("Economy", 500);
            await economy.setImplementations(await nativeImpl.getAddress(), await erc20Impl.getAddress());

            repToken = await deployClone("RepToken", 
                "Jurisdiction", "JUR", await registry.getAddress(), timelock.address, [], []);
            await repToken.setAdmin(timelock.address);
            claim = await deployClone("EconomyRepClaim", 
                await economy.getAddress(), await repToken.getAddress(), await registry.getAddress());
            await repToken.connect(timelock).setMinter(await claim.getAddress(), true);
            await economy.setMinCoolingOffPeriod(0); // instant signing in this fixture
            await economy.setCoolingOffPeriod(0);
            await economy.setDaoAddresses(timelock.address, await registry.getAddress(), deployer.address, await repToken.getAddress());
            await economy.connect(timelock).setPlatformFee(PLATFORM_FEE_BPS);
            await economy.connect(timelock).setAuthorFee(AUTHOR_FEE_BPS);

            testToken = await (await ethers.getContractFactory("TestToken")).deploy();
            await testToken.transfer(alice.address, ethers.parseEther("10000"));
            await testToken.transfer(aliceAlt.address, ethers.parseEther("10000"));
            const parityKey = `jurisdiction.economy.parity.${(await testToken.getAddress()).toLowerCase()}`;
            await registry.connect(timelock).editRegistry(parityKey, ethers.parseEther("1").toString());
        });

        it("rejects a platform fee below the floor", async function () {
            await expect(economy.connect(timelock).setPlatformFee(0)).to.be.revertedWith("Platform fee out of range");
            await expect(economy.connect(timelock).setPlatformFee(99)).to.be.revertedWith("Platform fee out of range");
        });

        it("wash trading via immediate release + reimburse pays the treasury for every REP minted", async function () {
            // Alice is author, backer and arbiter; her second wallet is the contractor.
            const amount = ethers.parseEther("1000");
            const immediate = amount * 2000n / 10000n;
            const platformFee = immediate * PLATFORM_FEE_BPS / 10000n;
            const authorFee = (immediate - platformFee) * AUTHOR_FEE_BPS / 10000n;
            const registryAddr = await registry.getAddress();

            const startBalances = (await testToken.balanceOf(alice.address)) + (await testToken.balanceOf(aliceAlt.address));
            const treasuryBefore = await testToken.balanceOf(registryAddr);

            for (let i = 0; i < 3; i++) {
                const project = await P.createProject(economy, {
                    name: "wash", author: alice, contractor: aliceAlt, arbiter: alice, token: testToken });

                await P.fund(project, alice, amount, 2000); // 20% immediate
                // Signing costs the contractor nothing, so each round costs the farmer only the fees
                expect(await P.gained(project, aliceAlt, () => P.sign(project, aliceAlt)))
                    .to.equal(immediate - platformFee - authorFee);
                await project.connect(aliceAlt).reimburse();
                expect(await P.gained(project, alice, () => project.connect(alice).withdrawAsContributor()))
                    .to.equal(amount - immediate);
                expect(await testToken.balanceOf(await project.getAddress())).to.equal(0n);
            }

            await claim.connect(alice).claim();
            await claim.connect(aliceAlt).claim();
            const repMinted = (await repToken.balanceOf(alice.address)) + (await repToken.balanceOf(aliceAlt.address));
            const treasuryGain = (await testToken.balanceOf(registryAddr)) - treasuryBefore;
            const endBalances = (await testToken.balanceOf(alice.address)) + (await testToken.balanceOf(aliceAlt.address));

            // Per round: the author fee and the immediate portion to Alice, the rest of it to her contractor
            expect(repMinted).to.equal(3n * (authorFee + immediate + immediate - platformFee - authorFee));
            expect(treasuryGain).to.equal(3n * platformFee);
            // Everything the farmer lost went to the treasury
            expect(startBalances - endBalances).to.equal(treasuryGain);
            // Each fee-paid token buys at most 2 * 10000 / MIN_PLATFORM_FEE_BPS REP (earning + spending side)
            const minFee = await economy.MIN_PLATFORM_FEE_BPS();
            expect(repMinted * minFee).to.be.lte(treasuryGain * 2n * 10000n);
        });
    });
});
// security.test.js
