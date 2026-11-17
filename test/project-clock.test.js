const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createJurisdiction, REP } = require("./helpers/jurisdiction");
const P = require("./helpers/projects");
const { Stage } = P;

const E = (n) => ethers.parseEther(String(n));

// Where the clock alone decides a step (the duration ending, the dispute window closing, the arbiter's
// time running out, a ruling passing its appeal period), anyone can take the step, and what happens
// next must not depend on whether somebody has. Each test runs two projects side by side: on one
// someone takes the step first, on the other nobody does, and the DAO's veto, its overrule and the
// parties' withdrawals must find both in the same place.
for (const kind of ["native", "ERC20"]) {
    describe(`Project steps the clock decides (${kind})`, function () {
        let f, economy, token, timelock, registry, author, contractor, arbiter, b1, b2, b3, outsider;
        const FEE = 500n, PLATFORM = 100n, AUTHOR = 100n;
        const platformFee = (x) => (x * PLATFORM + 9999n) / 10000n;
        const net = (x) => x - platformFee(x) - (x - platformFee(x)) * AUTHOR / 10000n;
        const deposit = (x) => x * FEE / 10000n;

        beforeEach(async function () {
            f = await P.economyFixture();
            ({ economy, timelock, registry } = f);
            [, , , , author, contractor, arbiter, b1, b2, b3, outsider] = await ethers.getSigners();
            token = kind === "ERC20" ? f.token : null;
            if (token) for (const s of [contractor, b1, b2, b3]) await token.transfer(s.address, E(10000));
        });

        // Signed, with b1: 60, b2: 30 and b3: 10 locked
        async function signed() {
            const p = await P.createProject(economy, { author, contractor, arbiter, token });
            await P.fund(p, b1, E(60));
            await P.fund(p, b2, E(30));
            await P.fund(p, b3, E(10));
            await P.sign(p, contractor);
            return p;
        }
        const pair = async () => [await signed(), await signed()];
        const withdrawn = (p, b) => P.gained(p, b, () => p.connect(b).withdrawAsContributor());
        const paid = (p) => P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor());

        it("a ruling past its appeal period is final: a veto finds nothing to do, whether or not anyone finalized it", async function () {
            const [finalized, untouched] = await pair();
            for (const p of [finalized, untouched]) {
                await P.toDispute(p, contractor, [b2]);
                await p.connect(arbiter).arbitrate(100, "the contractor wins");
            }
            await time.increaseTo((await untouched.appealEnds()) + 1n);
            await finalized.connect(outsider).finalizeArbitration();

            for (const p of [finalized, untouched]) {
                const arbiterGain = await P.gained(p, arbiter, () => p.connect(timelock).daoVeto(), false);
                // On the untouched project the veto's arrival is what finalizes the ruling, and pays the arbiter
                expect(arbiterGain).to.equal(p === untouched ? deposit(E(30)) - platformFee(deposit(E(30))) : 0n);
                expect(await p.stage()).to.equal(Stage.Closed);
                expect(await p.vetoFeeBps()).to.equal(0n);
                expect(await p.disputeResolution()).to.equal(100n);
                expect(await paid(p)).to.equal(net(E(100)));
                expect(await withdrawn(p, b2)).to.equal(0n);
            }
        });

        it("a ruling past its appeal period can't be overruled either", async function () {
            const p = await signed();
            await P.toDispute(p, contractor, [b2]);
            await p.connect(arbiter).arbitrate(100, "the contractor wins");
            await time.increaseTo((await p.appealEnds()) + 1n);
            await expect(p.connect(timelock).daoOverrule(0, "dao"))
                .to.be.revertedWith("DAO can only overrule an open ruling or a silent arbiter");
            expect(await p.stage()).to.equal(Stage.Appealable); // the refused overrule changed nothing
            // The contractor's withdrawal finds the ruling final: it finalizes it, which returns the
            // contractor's whole deposit at 100%, and pays the shares
            expect(await paid(p)).to.equal(net(E(100)) + deposit(E(30)));
            expect(await p.stage()).to.equal(Stage.Closed);
        });

        it("a dispute past the arbiter's deadline is over: no overrule and no veto, whether or not anyone closed it", async function () {
            const [closed, untouched] = await pair();
            const overruled = await signed();
            for (const p of [closed, untouched, overruled]) await P.toDispute(p, contractor, [b2]);
            await time.increaseTo((await overruled.arbitrationDeadline()) + 1n);
            await closed.connect(outsider).arbitrationPeriodExpired();

            // An overrule nobody registered in time finds the dispute over
            await expect(overruled.connect(timelock).daoOverrule(100, "late"))
                .to.be.revertedWith("DAO can only overrule an open ruling or a silent arbiter");
            expect(await overruled.stage()).to.equal(Stage.Dispute);

            for (const p of [closed, untouched, overruled]) {
                await p.connect(timelock).daoVeto();
                expect(await p.stage()).to.equal(Stage.Closed);
                expect(await p.vetoFeeBps()).to.equal(0n);
                // The backer who disputed takes share and deposit back in full, with no platform fee
                expect(await withdrawn(p, b2)).to.equal(E(30) + deposit(E(30)));
                expect(await paid(p)).to.equal(net(E(70)));
            }
        });

        it("a silent arbiter can be overruled up to the arbiter's deadline", async function () {
            const p = await signed();
            await P.toDispute(p, contractor, [b2]);
            await time.setNextBlockTimestamp(await p.arbitrationDeadline());
            await p.connect(timelock).daoOverrule(50, "dao"); // the last moment
            expect(await p.stage()).to.equal(Stage.Closed);
            expect(await p.disputeResolution()).to.equal(50n);
        });

        it("a project past its duration has closed: a veto charges nothing, whether or not anyone closed it", async function () {
            const [closed, untouched] = await pair();
            await time.increaseTo((await untouched.deadline()) + 1n);
            await closed.connect(outsider).closeExpired();
            const treasuryBefore = await P.balanceOf(untouched, registry);
            for (const p of [closed, untouched]) {
                await p.connect(timelock).daoVeto();
                expect(await p.stage()).to.equal(Stage.Closed);
                expect(await p.vetoFeeBps()).to.equal(0n);
                expect(await withdrawn(p, b1)).to.equal(E(60));
            }
            expect(await P.balanceOf(untouched, registry)).to.equal(treasuryBefore);
        });

        it("a backer's withdrawal takes the step itself", async function () {
            const expired = await signed();
            await time.increaseTo((await expired.deadline()) + 1n);
            await expect(expired.connect(b1).withdrawAsContributor()).to.emit(expired, "DurationExpired");
            expect(await expired.stage()).to.equal(Stage.Closed);

            const timedOut = await signed();
            await P.toDispute(timedOut, contractor, [b2]);
            await time.increaseTo((await timedOut.arbitrationDeadline()) + 1n);
            // The close sends the contractor's deposit back on the way
            expect(await P.gained(timedOut, contractor, () => timedOut.connect(b2).withdrawAsContributor(), false))
                .to.equal(deposit(E(30)));
            expect(await timedOut.stage()).to.equal(Stage.Closed);

            const ruled = await signed();
            await P.toDispute(ruled, contractor, [b2]);
            await ruled.connect(arbiter).arbitrate(40, "ruling");
            await time.increaseTo((await ruled.appealEnds()) + 1n);
            await expect(ruled.connect(b2).withdrawAsContributor()).to.emit(ruled, "ArbitrationFinalized");
            expect(await ruled.disputeResolution()).to.equal(40n);
        });

        it("before the clock has decided, nothing is taken early", async function () {
            const p = await signed();
            await expect(p.connect(b1).withdrawAsContributor()).to.be.revertedWith(
                "Withdrawals only allowed when the project is open, pending or closed.");
            await P.toDispute(p, contractor, [b2]);
            await expect(p.connect(b2).withdrawAsContributor()).to.be.revertedWith(
                "Withdrawals only allowed when the project is open, pending or closed.");
            await p.connect(arbiter).arbitrate(40, "ruling");
            await expect(p.connect(b2).withdrawAsContributor()).to.be.revertedWith(
                "Withdrawals only allowed when the project is open, pending or closed.");
            // Inside the appeal period a veto still lands, and the arbiter who ruled is not paid
            const arbiterGain = await P.gained(p, arbiter, () => p.connect(timelock).daoVeto(), false);
            expect(arbiterGain).to.equal(0n);
            expect(await p.vetoFeeBps()).to.equal(PLATFORM);
        });
    });
}

// The same with a real governor: a veto proposed after the appeal period has ended can't be registered
// on the project, and when it executes it finds the ruling final.
describe("Project steps the clock decides, with a DAO", function () {
    it("a veto proposed after the appeal period ended doesn't overturn the ruling", async function () {
        const [, member, contractor, arbiter, , backer] = await ethers.getSigners();
        const j = await createJurisdiction(member, { members: [member.address], amounts: [REP(1000)], modules: ["economy"] });
        await j.rep.connect(member).delegate(member.address);
        const project = await P.createProject(j.economy, { author: member, contractor, arbiter });
        await P.fund(project, member, E(1));
        await P.fund(project, backer, E(3));
        await P.sign(project, contractor);
        await P.toDispute(project, contractor, [member]);
        await project.connect(arbiter).arbitrate(100, "the contractor wins");
        await time.increaseTo((await project.appealEnds()) + 1n);

        const call = [[await project.getAddress()], [0n], [project.interface.encodeFunctionData("daoVeto")]];
        const description = "Veto after the appeal period";
        const rc = await (await j.dao.connect(member).propose(...call, description)).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        const args = [...call, ethers.id(description)];
        await expect(project.registerDaoProposal(...args)).to.be.revertedWith("The window to hold this project has closed");

        await time.increase(1);
        await j.dao.connect(member).castVote(id, 1);
        await time.increase(Number(await j.dao.votingPeriod()) + 1);
        await j.dao.queue(...args);
        await time.increase(Number(await j.timelock.getMinDelay()) + 1);
        await j.dao.execute(...args); // nobody finalized the ruling before this

        expect(await project.stage()).to.equal(Stage.Closed);
        expect(await project.disputeResolution()).to.equal(100n);
        expect(await project.vetoFeeBps()).to.equal(0n);
        expect(await project.availableToContractor()).to.equal(E(4));
        expect(await P.gained(project, member, () => project.connect(member).withdrawAsContributor())).to.equal(0n);
    });
});
