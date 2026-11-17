const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { passCoolingOff } = require("./helpers/coolingOff");
const { deployClone } = require("./helpers/clones");
const { createJurisdiction, REP } = require("./helpers/jurisdiction");

// The Projects module's guards from the third review: each case was first reproduced against the code
// before its fix.
describe("Projects guards", function () {
    const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
    const E = (n) => ethers.parseEther(String(n));
    let deployer, timelock, author, backer, contractor, arbiter, x;
    let economy, registry, repToken, claim;

    beforeEach(async function () {
        [deployer, timelock, author, backer, contractor, arbiter, x] = await ethers.getSigners();
        registry = await deployClone("Registry", timelock.address, deployer.address);
        const nativeImpl = await (await ethers.getContractFactory("NativeProject")).deploy();
        const erc20Impl = await (await ethers.getContractFactory("ERC20Project")).deploy();
        economy = await deployClone("Economy", 500);
        await economy.setImplementations(await nativeImpl.getAddress(), await erc20Impl.getAddress());
        repToken = await deployClone("RepToken", "Jurisdiction", "JUR", await registry.getAddress(), timelock.address, [], []);
        await repToken.setAdmin(timelock.address);
        claim = await deployClone("EconomyRepClaim", await economy.getAddress(), await repToken.getAddress(), await registry.getAddress());
        await repToken.connect(timelock).setMinter(await claim.getAddress(), true);
        await economy.setMinCoolingOffPeriod(0);
        await economy.setCoolingOffPeriod(60);
        await economy.setDaoAddresses(timelock.address, await registry.getAddress(), deployer.address, await repToken.getAddress());
        await registry.connect(timelock).editRegistry(`jurisdiction.economy.parity.${NATIVE.toLowerCase()}`, E(1).toString());
    });

    const projectFrom = async (rc, kind = "NativeProject") =>
        ethers.getContractAt(kind, rc.logs.map((l) => { try { return economy.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "NewProject").args.contractAddress);
    const native = async (from = author, c = contractor.address, a = arbiter.address) =>
        projectFrom(await (await economy.connect(from).createProject("p", c, a, "t", "r", "d")).wait());
    const erc20 = async (tok, c = contractor.address) =>
        projectFrom(await (await economy.connect(author).createERC20Project("e", c, arbiter.address, "t", "r", "d",
            await tok.getAddress())).wait(), "ERC20Project");
    async function signedNative(p, amount = E(10)) {
        await p.connect(backer).sendFunds({ value: amount });
        await passCoolingOff(p);
        await p.connect(contractor).signContract({ value: E(1) });
    }

    describe("payees that refuse payment", function () {
        it("an arbiter refusing payment can't freeze the ruling: its fee is owed to it instead", async function () {
            const party = await (await ethers.getContractFactory("RejectingParty")).deploy();
            const p = await native(author, contractor.address, await party.getAddress());
            await signedNative(p);
            await p.connect(contractor).disputeAsContractor();
            await party.exec(await p.getAddress(), p.interface.encodeFunctionData("arbitrate", [100, "r"]));
            await party.setReject(true);
            await time.increase(Number(await economy.appealPeriod()) + 1);
            await expect(p.finalizeArbitration()).to.emit(p, "PaymentOwed");
            expect(await p.stage()).to.equal(6n);
            const owed = await p.owed(await party.getAddress());
            expect(owed).to.be.gt(0n);
            await p.connect(contractor).withdrawAsContractor();
            await party.setReject(false);
            await expect(party.exec(await p.getAddress(), p.interface.encodeFunctionData("claimOwed")))
                .to.changeEtherBalance(party, owed);
        });

        it("an author refusing payment can't freeze the contractor's payout", async function () {
            const auth = await (await ethers.getContractFactory("RejectingParty")).deploy();
            const p = await projectFrom(await (await auth.exec(await economy.getAddress(), economy.interface.encodeFunctionData(
                "createProject", ["q", contractor.address, arbiter.address, "t", "r", "d"]))).wait());
            await signedNative(p);
            await p.connect(backer).voteToReleasePayment();
            await auth.setReject(true);
            await expect(p.connect(contractor).withdrawAsContractor()).to.emit(p, "PaymentOwed");
            expect(await p.owed(await auth.getAddress())).to.be.gt(0n);
            await expect(p.connect(x).claimOwed()).to.be.revertedWith("Nothing owed");
        });
    });

    describe("ERC20 projects", function () {
        it("a token that calls back (ERC777 hooks) can't sign the contract twice", async function () {
            const tok = await (await ethers.getContractFactory("HookToken")).deploy();
            const signer = await (await ethers.getContractFactory("ReentrantSigner")).deploy();
            const p = await erc20(tok, await signer.getAddress());
            await tok.mint(backer.address, E(100));
            await tok.connect(backer).approve(await p.getAddress(), E(100));
            await p.connect(backer).sendFundsWithImmediate(E(100), 2000);
            await tok.mint(await signer.getAddress(), E(10));
            await signer.setProject(await p.getAddress(), await tok.getAddress());
            await passCoolingOff(p);
            await expect(signer.sign()).to.be.reverted; // the nested sign finds the project signed
            expect(await p.stage()).to.equal(1n);
        });

        it("a token that charges a fee on transfer is refused", async function () {
            const tok = await (await ethers.getContractFactory("FeeOnTransferToken")).deploy();
            const p = await erc20(tok);
            await tok.mint(backer.address, E(100));
            await tok.connect(backer).approve(await p.getAddress(), E(100));
            await expect(p.connect(backer).sendFunds(E(100))).to.be.revertedWith("Tokens that charge a fee on transfer are not supported");
        });

        it("with a 0% arbitration fee, a token that refuses zero transfers still signs and settles", async function () {
            await economy.connect(timelock).setArbitrationFee(0);
            const tok = await (await ethers.getContractFactory("ZeroRevertToken")).deploy();
            const p = await erc20(tok);
            await tok.mint(backer.address, E(100));
            await tok.connect(backer).approve(await p.getAddress(), E(100));
            await p.connect(backer).sendFunds(E(100));
            await passCoolingOff(p);
            await p.connect(contractor).signContract();
            await p.connect(contractor).disputeAsContractor();
            await time.increase(Number(await economy.appealPeriod()) + 1);
            await p.connect(timelock).daoOverrule(50, "half"); // silent arbiter: its (zero) fee is forfeited
            expect(await p.stage()).to.equal(6n);
            await p.connect(backer).withdrawAsContributor();
            await p.connect(contractor).reclaimArbitrationStake().catch(() => {}); // nothing staked
        });
    });

    describe("settings and implementations", function () {
        it("period settings are bounded, so a timestamp plus a period can't overflow", async function () {
            const MAX = await economy.MAX_PERIOD();
            expect(MAX).to.equal(365n * 86400n);
            for (const f of ["setArbitrationTimeout", "setAppealPeriod", "setCoolingOffPeriod"]) {
                await expect(economy.connect(timelock)[f](MAX + 1n)).to.be.revertedWith("Period too long");
                await economy.connect(timelock)[f](MAX);
            }
        });

        it("the project implementations can't be initialized", async function () {
            for (const kind of ["NativeProject", "ERC20Project"]) {
                const impl = await (await ethers.getContractFactory(kind)).deploy();
                const args = kind === "NativeProject"
                    ? [x.address, "x", x.address, ethers.ZeroAddress, ethers.ZeroAddress, "", "", x.address, x.address]
                    : [x.address, x.address, "x", x.address, ethers.ZeroAddress, ethers.ZeroAddress, "", "", x.address, x.address];
                await expect(impl.initialize(...args)).to.be.revertedWithCustomError(impl, "InvalidInitialization");
            }
        });

        it("native funding of zero is refused", async function () {
            const p = await native();
            await expect(p.connect(backer).sendFunds({ value: 0 })).to.be.revertedWith("Amount must be greater than zero.");
        });
    });

    describe("disputes", function () {
        it("the arbiter rules within the arbitration timeout, and the timeout close starts strictly after it", async function () {
            const p = await native();
            await signedNative(p);
            await p.connect(contractor).disputeAsContractor();
            const deadline = await p.arbitrationDeadline();
            await time.setNextBlockTimestamp(deadline);
            await expect(p.arbitrationPeriodExpired()).to.be.revertedWith("Arbitration period has not expired yet");
            await expect(p.connect(arbiter).arbitrate(100, "late")).to.be.revertedWith("The arbitration period has ended");
            await p.arbitrationPeriodExpired();
            expect(await p.spentBy(backer.address)).to.equal(0n);
        });
    });

    describe("the REP claim", function () {
        async function released(p) {
            await signedNative(p);
            await p.connect(backer).voteToReleasePayment();
        }

        it("costs the same however many projects name the claimant as contractor or arbiter", async function () {
            await released(await native());
            const g0 = await claim.connect(backer).claim.estimateGas();
            for (let i = 0; i < 40; i++) await economy.connect(author).createProject("f", backer.address, backer.address, "", "", "");
            const g1 = await claim.connect(backer).claim.estimateGas();
            expect(g1 - g0).to.be.lt(2000n);
        });

        it("claiming while the rate is 0 mints nothing and loses nothing", async function () {
            await released(await native());
            await registry.connect(timelock).editRegistry("jurisdiction.economy.rep_rate_bps", "0");
            expect(await claim.connect(backer).claim.staticCall()).to.equal(0n);
            await claim.connect(backer).claim();
            await registry.connect(timelock).editRegistry("jurisdiction.economy.rep_rate_bps", "");
            expect(await claim.claimable(backer.address)).to.equal(E(10));
            await claim.connect(backer).claim();
            expect(await repToken.balanceOf(backer.address)).to.equal(E(10));
        });

        it("a malformed parity skips that token without losing it; a malformed rate pauses the claim", async function () {
            await released(await native());
            const key = `jurisdiction.economy.parity.${NATIVE.toLowerCase()}`;
            await registry.connect(timelock).editRegistry(key, "1e18");
            await claim.connect(backer).claim();
            expect(await repToken.balanceOf(backer.address)).to.equal(0n);
            await registry.connect(timelock).editRegistry(key, E(1).toString());
            await claim.connect(backer).claim();
            expect(await repToken.balanceOf(backer.address)).to.equal(E(10));

            await registry.connect(timelock).editRegistry("jurisdiction.economy.rep_rate_bps", "ten");
            expect(await claim.claimable(x.address)).to.equal(0n);
            expect(await claim.connect(x).claim.staticCall()).to.equal(0n);
        });
    });
});

// The same guards where a real governor is needed (a 60/40 DAO)
describe("Projects guards with a DAO", function () {
    const E = (n) => ethers.parseEther(String(n));
    let a, b, c, d;

    before(async function () {
        [, a, b, c, d] = await ethers.getSigners();
    });

    async function dao() {
        const j = await createJurisdiction(a, {
            members: [a.address, b.address], amounts: [REP(600), REP(400)], votingPeriod: 60, modules: ["economy"],
        });
        for (const m of [a, b]) await j.rep.connect(m).delegate(m.address);
        await time.increase(1);
        return j;
    }
    const project = async (j, rc) => ethers.getContractAt("NativeProject",
        rc.logs.map((l) => { try { return j.economy.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "NewProject").args.contractAddress);

    it("a hold on the timeout close doesn't let a silent arbiter rule late", async function () {
        const j = await dao();
        const p = await project(j, await (await j.economy.connect(c).createProject("s", d.address, c.address, "", "", "")).wait());
        await p.connect(b).sendFunds({ value: E(10) });
        await time.increase(61);
        await p.connect(d).signContract({ value: E(1) });
        await p.connect(d).disputeAsContractor();
        const overrule = [[await p.getAddress()], [0n], [p.interface.encodeFunctionData("daoOverrule", [0, "x"])]];
        await time.increaseTo((await p.arbitrationDeadline()) - 30n);
        const rc = await (await j.dao.connect(a).propose(...overrule, "hold")).wait();
        await p.registerDaoProposal(...overrule, ethers.id("hold"));
        await time.increaseTo((await p.arbitrationDeadline()) + 1n);
        await expect(p.connect(c).arbitrate(100, "late")).to.be.revertedWith("The arbitration period has ended");
        expect(rc.status).to.equal(1);
    });

    it("a batched veto still lands on the projects that are open when one has closed", async function () {
        const j = await dao();
        const ps = [];
        for (let i = 0; i < 2; i++) {
            const p = await project(j, await (await j.economy.connect(c).createProject("b", d.address, c.address, "", "", "")).wait());
            await p.connect(b).sendFunds({ value: E(1) });
            ps.push(p);
        }
        await time.increase(61);
        for (const p of ps) await p.connect(d).signContract({ value: E(1) });
        const veto = [[await ps[0].getAddress(), await ps[1].getAddress()], [0n, 0n],
            [ps[0].interface.encodeFunctionData("daoVeto"), ps[1].interface.encodeFunctionData("daoVeto")]];
        const rc = await (await j.dao.connect(a).propose(...veto, "veto both")).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        await time.increase(1);
        await j.dao.connect(b).castVote(id, 0);
        await j.dao.connect(a).castVote(id, 1);
        await ps[0].connect(d).reimburse();
        await j.dao.queue(...veto, ethers.id("veto both"));
        await j.dao.execute(...veto, ethers.id("veto both"));
        expect(await ps[1].stage()).to.equal(6n);
        expect(await ps[1].vetoFeeBps()).to.be.gt(0n);
    });
});
