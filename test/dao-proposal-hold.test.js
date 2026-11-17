const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { suite, prepare, createJurisdiction, REP } = require("./helpers/jurisdiction");
const { passCoolingOff } = require("./helpers/coolingOff");
const { deployClone } = require("./helpers/clones");
const P = require("./helpers/projects");
const { Stage } = P;

const E = (n) => ethers.parseEther(String(n));

// A project waits for its DAO: a veto or overrule proposal registered inside a window (cooling-off,
// the dispute window, the arbitration deadline, the appeal window) holds signing, the payout of the
// undisputed shares, the timeout close or finalization until the proposal could last land.
// Cooling-off has a fixed minimum.
describe("DAO proposal holds", function () {
    let member, contractor, arbiter, outsider, backer;

    before(async function () {
        [, member, contractor, arbiter, outsider, backer] = await ethers.getSigners();
    });

    // A pending project in a real jurisdiction: member has put in 1, backer 3
    async function setup() {
        const j = await createJurisdiction(member, { members: [member.address], amounts: [REP(1000)], modules: ["economy"] });
        await j.rep.connect(member).delegate(member.address);
        const project = await P.createProject(j.economy, { author: member, contractor, arbiter });
        await P.fund(project, member, E(1));
        await P.fund(project, backer, E(3));
        return { ...j, project };
    }

    async function signed() {
        const j = await setup();
        await P.sign(j.project, contractor);
        return j;
    }

    async function propose(dao, call, description) {
        const p = [[call.target], [0n], [call.data], description];
        const rc = await (await dao.connect(member).propose(...p)).wait();
        const id = rc.logs.map((l) => { try { return dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        return { id, args: [p[0], p[1], p[2], ethers.id(description)] };
    }

    // Votes `support`, waits out the vote, and (when it passed) queues and executes
    async function decide(dao, timelock, p, support) {
        await time.increase(1);
        await dao.connect(member).castVote(p.id, support);
        await time.increase(Number(await dao.votingPeriod()) + 1);
        if (!support) return;
        await dao.queue(...p.args);
        await time.increase(Number(await timelock.getMinDelay()) + 1);
        await dao.execute(...p.args);
    }

    const veto = async (project) => ({ target: await project.getAddress(), data: project.interface.encodeFunctionData("daoVeto") });
    const overrule = async (project, pct) => ({
        target: await project.getAddress(), data: project.interface.encodeFunctionData("daoOverrule", [pct, "dao"]),
    });

    // When a proposal not yet queued could last land: its deadline, a day to queue, the timelock delay, a day to execute
    async function lastLanding(dao, timelock, id) {
        return (await dao.proposalDeadline(id)) + 2n * 86400n + (await timelock.getMinDelay());
    }

    it("a veto registered during cooling-off holds signing until it could last land, even if defeated", async function () {
        const { dao, timelock, project } = await setup();
        const p = await propose(dao, await veto(project), "Veto it");
        const until = await lastLanding(dao, timelock, p.id);
        await expect(project.connect(outsider).registerDaoProposal(...p.args))
            .to.emit(project, "DaoProposalRegistered").withArgs(p.id, false, until);
        expect(await project.heldUntil()).to.equal(until);

        await decide(dao, timelock, p, 0);
        expect(await dao.state(p.id)).to.equal(3); // Defeated, and still held
        await time.increaseTo(until - 1n);
        await expect(project.connect(contractor).signContract())
            .to.be.revertedWith("A DAO proposal about this project is pending");
        expect(await project.heldByDao()).to.equal(true); // the last second held
        await project.connect(contractor).signContract();
        expect(await project.stage()).to.equal(Stage.Ongoing);
    });

    describe("in the dispute window", function () {
        it("a registered veto holds the payout, and lands on every share", async function () {
            const { dao, timelock, registry, project } = await signed();
            await project.connect(contractor).declareDone();
            const p = await propose(dao, await veto(project), "Veto before it pays");
            const until = await lastLanding(dao, timelock, p.id);
            await expect(project.connect(outsider).registerDaoProposal(...p.args))
                .to.emit(project, "DaoProposalRegistered").withArgs(p.id, false, until);

            // The dispute window closes before the veto has been executed: nothing is paid
            await time.increase(1);
            await dao.connect(member).castVote(p.id, 1);
            await time.increaseTo((await project.reviewEnds()) + 1n);
            expect(await project.reviewOver()).to.equal(false);
            await expect(project.closeReview()).to.be.revertedWith("The dispute window is still open");
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            expect(await project.spentBy(backer.address)).to.equal(0n);

            const treasuryBefore = await ethers.provider.getBalance(registry);
            await dao.queue(...p.args);
            await time.increase(Number(await timelock.getMinDelay()) + 1);
            await dao.execute(...p.args);
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.vetoFeeBps()).to.equal(250n); // the platform fee of this jurisdiction
            expect((await ethers.provider.getBalance(registry)) - treasuryBefore).to.equal(E(4) * 250n / 10000n);
            expect(await P.gained(project, backer, () => project.connect(backer).withdrawAsContributor())).to.equal(E(3) * 9750n / 10000n);
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
        });

        it("a defeated veto delays the payout and the time to contest, and changes nothing else", async function () {
            const { dao, timelock, project } = await signed();
            await project.connect(contractor).declareDone();
            await P.dispute(project, member);
            const p = await propose(dao, await veto(project), "Veto that fails");
            await project.registerDaoProposal(...p.args);
            const until = await project.heldUntil();
            await decide(dao, timelock, p, 0);

            // The contractor's time to contest runs from the end of the hold, not from the window's end
            expect(until).to.be.gt(await project.reviewEnds());
            expect(await project.contestDeadline()).to.equal(until + (await project.terms()).contestWindow);
            await time.increaseTo(until - 1n);
            await expect(P.contest(project, contractor)).to.be.revertedWith("The dispute window is still open");
            await time.increaseTo(until + 1n);
            // The share nobody disputed is paid, and the contractor can still contest the other
            const net = (x) => { const pf = x * 250n / 10000n; return x - pf - (x - pf) * 500n / 10000n; };
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor())).to.equal(net(E(3)));
            await P.contest(project, contractor);
            expect(await project.stage()).to.equal(Stage.Dispute);
        });

        it("a veto proposed while the work is ongoing holds the payout that follows the declaration", async function () {
            const { dao, timelock, project } = await signed();
            const p = await propose(dao, await veto(project), "Veto a project under way");
            const until = await lastLanding(dao, timelock, p.id);
            await expect(project.registerDaoProposal(...p.args))
                .to.emit(project, "DaoProposalRegistered").withArgs(p.id, false, until);
            // The contractor declares at once, and the dispute window is shorter than the vote
            await project.connect(contractor).declareDone();
            await time.increase(1);
            await dao.connect(member).castVote(p.id, 1);
            await time.increaseTo((await project.reviewEnds()) + 1n);
            expect(until).to.be.gt(await project.reviewEnds());
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            await dao.queue(...p.args);
            await time.increase(Number(await timelock.getMinDelay()) + 1);
            await dao.execute(...p.args);
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.availableToContractor()).to.equal(0n);
            expect(await P.gained(project, backer, () => project.connect(backer).withdrawAsContributor())).to.equal(E(3) * 9750n / 10000n);
        });

        it("a veto can't be registered on an ongoing project once its duration has ended", async function () {
            const { dao, project } = await signed();
            await time.increaseTo((await project.deadline()) + 1n);
            const p = await propose(dao, await veto(project), "Veto an expired project");
            await expect(project.registerDaoProposal(...p.args)).to.be.revertedWith("The window to hold this project has closed");
        });

        it("a veto proposed after the window has closed can't hold what is already the contractor's", async function () {
            const { dao, timelock, project } = await signed();
            await project.connect(contractor).declareDone();
            await P.dispute(project, member);
            await P.passReview(project);
            const p = await propose(dao, await veto(project), "Veto too late to hold");
            await expect(project.registerDaoProposal(...p.args)).to.be.revertedWith("The window to hold this project has closed");
            await P.contest(project, contractor);
            // It still lands, on the disputed share only
            await decide(dao, timelock, p, 1);
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.availableToContractor()).to.equal(E(3));
            expect(await P.gained(project, backer, () => project.connect(backer).withdrawAsContributor())).to.equal(0n);
            expect(await P.gained(project, member, () => project.connect(member).withdrawAsContributor()))
                .to.equal(E(1) * 9750n / 10000n + await project.depositOf(member.address));
        });
    });

    it("an overrule registered in the appeal window holds finalization and lands after the window", async function () {
        const { dao, timelock, project } = await signed();
        await P.toDispute(project, contractor, [member]);
        await project.connect(arbiter).arbitrate(30, "ruling");

        const p = await propose(dao, await overrule(project, 80), "Overrule");
        await expect(project.connect(outsider).registerDaoProposal(...p.args))
            .to.emit(project, "DaoProposalRegistered").withArgs(p.id, true, await lastLanding(dao, timelock, p.id));
        await time.increase(1);
        await dao.connect(member).castVote(p.id, 1);
        await time.increaseTo((await project.appealEnds()) + 1n);
        await expect(project.finalizeArbitration()).to.be.revertedWith("A DAO proposal about this project is pending");

        await time.increase(Number(await dao.votingPeriod()) + 1);
        await dao.queue(...p.args);
        await time.increase(Number(await timelock.getMinDelay()) + 1);
        await dao.execute(...p.args);
        expect(await project.stage()).to.equal(Stage.Closed);
        expect(await project.disputeResolution()).to.equal(80n);
    });

    it("a proposal registered before the arbitration deadline holds the timeout close", async function () {
        const { dao, economy, project } = await signed();
        await P.toDispute(project, contractor, [member]);
        const deadline = await project.arbitrationDeadline();
        expect(await economy.arbitrationTimeout()).to.equal(30n * 86400n);
        expect(deadline).to.equal((await project.disputeStarted()) + (await economy.arbitrationTimeout()));

        await time.increaseTo(deadline - 10n);
        const p = await propose(dao, await overrule(project, 80), "The arbiter is silent");
        await project.registerDaoProposal(...p.args);
        await time.increaseTo(deadline + 1n);
        await expect(project.arbitrationPeriodExpired()).to.be.revertedWith("A DAO proposal about this project is pending");
        await time.increaseTo(await project.heldUntil());
        await project.arbitrationPeriodExpired();
        expect(await project.stage()).to.equal(Stage.Closed);
    });

    it("refuses registrations outside a window, about other projects or unknown; repeats change nothing", async function () {
        const { dao, project } = await setup();
        const other = await propose(dao, { target: outsider.address, data: project.interface.encodeFunctionData("daoVeto") }, "Elsewhere");
        await expect(project.registerDaoProposal(...other.args)).to.be.revertedWith("Proposal doesn't veto or overrule this project");
        const unknown = [[await project.getAddress()], [0n], [(await veto(project)).data], ethers.id("never proposed")];
        await expect(project.registerDaoProposal(...unknown)).to.be.revertedWithCustomError(dao, "GovernorNonexistentProposal");
        const p = await propose(dao, await veto(project), "Veto once");
        await project.registerDaoProposal(...p.args);
        const held = await project.heldUntil();
        await project.registerDaoProposal(...p.args);
        expect(await project.heldUntil()).to.equal(held);

        // After cooling-off a veto still lands, but doesn't hold signing
        await passCoolingOff(project);
        const lateVeto = await propose(dao, await veto(project), "Veto after cooling-off");
        await expect(project.registerDaoProposal(...lateVeto.args)).to.be.revertedWith("The window to hold this project has closed");
        await time.increaseTo(held);
        await project.connect(contractor).signContract();

        await P.toDispute(project, contractor, [member]);
        await project.connect(arbiter).arbitrate(30, "ruling");
        await time.increaseTo((await project.appealEnds()) + 1n);
        const late = await propose(dao, await overrule(project, 80), "Too late");
        await expect(project.registerDaoProposal(...late.args)).to.be.revertedWith("The window to hold this project has closed");
        await project.finalizeArbitration();
        expect(await project.disputeResolution()).to.equal(30n);
    });

    it("the arbitration timeout is a DAO setting", async function () {
        const { economy } = await setup();
        await expect(economy.connect(outsider).setArbitrationTimeout(86400)).to.be.revertedWith("Protected");
    });

    it("keeps cooling-off at or above the minimum the setup fixed", async function () {
        const j = await setup();
        expect(await j.economy.minCoolingOffPeriod()).to.equal(60n); // a local chain's minimum
        await expect(j.economy.connect(member).setMinCoolingOffPeriod(0)).to.be.revertedWith("Protected");

        const s = await suite();
        await expect(prepare(s, member, j.core, "economy", { params: { arbitrationFeeBps: 250, platformFeeBps: 250,
            authorFeeBps: 500, coolingOffPeriod: 30, disputeWindow: 300, projectThreshold: 0, appealPeriod: 120,
            contestWindow: 300 } }))
            .to.be.revertedWith("Cooling-off below the minimum");

        const econ = await deployClone("Economy", 500);
        expect(await econ.minCoolingOffPeriod()).to.equal(86400n);
        await expect(econ.setCoolingOffPeriod(3600)).to.be.revertedWith("Cooling-off below the minimum");
    });
});
