const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("./helpers/projects");
const { Stage } = P;

const E = (n) => ethers.parseEther(String(n));

// The reputation ledger against the money that really moved, on every path a project can take: a
// backer's spending is exactly what they are out of pocket and never goes down once reported, the
// earnings recorded are exactly what each payee received, and nothing is created. The immediate
// portions paid at signing are the one payment outside the ledger: they earn nobody reputation.
describe("Project ledger against real money", function () {
    let f, economy, token, timelock, registry, author, contractor, arbiter, b1, b2, b3;
    let p, last, start, everyone, backers;

    beforeEach(async function () {
        f = await P.economyFixture();
        ({ economy, timelock, registry, token } = f);
        [, , , , author, contractor, arbiter, b1, b2, b3] = await ethers.getSigners();
        backers = [b1, b2, b3];
        everyone = [author, contractor, arbiter, b1, b2, b3, registry];
        for (const s of [author, contractor, arbiter, b1, b2, b3]) await token.transfer(s.address, E(10000));
        start = {};
        for (const s of everyone) start[s.address] = await token.balanceOf(s.address);
        p = await P.createProject(economy, { author, contractor, arbiter, token });
        last = {};
        for (const b of backers) last[b.address] = 0n;
        await P.fund(p, b1, E(60), 2000);
        await P.fund(p, b2, E(30), 0);
        await P.fund(p, b3, E(10) + 7n, 1000);
    });

    // spentBy never goes down, whatever happened since it was last read (a transaction or the clock)
    async function track() {
        for (const b of backers) {
            const s = await p.spentBy(b.address);
            expect(s, `spentBy went down for ${b.address}`).to.be.gte(last[b.address]);
            last[b.address] = s;
        }
    }
    async function step(fn) { await (await fn()).wait(); await track(); }
    async function wait(ts) { await time.increaseTo(BigInt(ts) + 1n); await track(); }

    // Everyone takes what is theirs, then the ledger is compared with what really moved
    async function settleAndCheck() {
        expect(await p.stage()).to.equal(Stage.Closed);
        await track();
        for (const b of backers) {
            if (!(await p.contributorSettled(b.address))) await step(() => p.connect(b).withdrawAsContributor());
        }
        if ((await p.availableToContractor()) > 0n) await step(() => p.connect(contractor).withdrawAsContractor());
        await track();
        const t = await token.getAddress();
        const delta = {};
        for (const s of everyone) delta[s.address] = (await token.balanceOf(s.address)) - start[s.address];
        // The advance: what the immediate portions paid at signing, to the contractor and (the author's
        // fee on it) to the author. It is outside the ledger on both sides.
        const advanced = await p.immediateReleased();
        const advanceToAuthor = advanced * (await p.terms()).authorFeeBps / 10000n;
        // A backer's spending is exactly what they are out of pocket, less their own advance
        for (const b of backers) {
            const own = advanced > 0n ? (await p.contributions(b.address)).immediate : 0n;
            expect(await p.spentBy(b.address), "spending != loss").to.equal(-delta[b.address] - own);
        }
        // Earnings are exactly what was received, less the advance (the contractor also pays their part
        // of the arbiter fee)
        const cd = await p.contractorDeposit();
        const lost = (await p.feeCharged()) ? cd - cd * (await p.disputeResolution()) / 100n : 0n;
        expect(await economy.earnings(contractor.address, t)).to.equal(delta[contractor.address] + lost - (advanced - advanceToAuthor));
        expect(await economy.earnings(author.address, t)).to.equal(delta[author.address] - advanceToAuthor);
        expect(await economy.earnings(arbiter.address, t)).to.equal(delta[arbiter.address]);
        // Nothing is created: what left the backers and the contractor went to payees, treasury or dust
        const held = await token.balanceOf(await p.getAddress());
        let sum = held;
        for (const s of everyone) sum += delta[s.address];
        expect(sum).to.equal(0n);
        expect(held).to.be.lt(10n);
        expect(await p.escrowed()).to.equal(held);
        // The Economy's merged view agrees with the project
        for (const b of backers) {
            const l = await economy.ledgerOf(b.address);
            const spent = await p.spentBy(b.address);
            expect(l.spentAmounts.length ? l.spentAmounts[0] : 0n).to.equal(spent);
        }
    }

    const declared = async (disputers) => {
        await step(() => P.sign(p, contractor));
        await step(() => p.connect(contractor).declareDone());
        for (const b of disputers) await step(() => P.dispute(p, b));
    };
    const contested = async (disputers) => {
        await declared(disputers);
        await wait(await p.reviewEnds());
        await step(() => P.contest(p, contractor));
    };

    it("never signed, vetoed while pending", async function () {
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
    it("vetoed while ongoing", async function () {
        await step(() => P.sign(p, contractor));
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
    it("reimbursed", async function () {
        await step(() => P.sign(p, contractor));
        await step(() => p.connect(contractor).reimburse());
        await settleAndCheck();
    });
    it("expired", async function () {
        await step(() => P.sign(p, contractor));
        await wait(await p.deadline());
        await step(() => p.closeExpired());
        await settleAndCheck();
    });
    it("undisputed", async function () {
        await declared([]);
        await wait(await p.reviewEnds());
        expect(await p.spentBy(b1.address)).to.equal(E(48)); // by the clock: the locked 48 of b1's 60
        await step(() => p.closeReview());
        await settleAndCheck();
    });
    it("uncontested", async function () {
        await declared([b2, b3]);
        await wait(await p.reviewEnds());
        await wait(await p.contestDeadline());
        await step(() => p.closeReview());
        await settleAndCheck();
    });
    for (const percent of [0, 1, 37, 99, 100]) {
        it(`ruled ${percent}%`, async function () {
            await contested([b2, b3]);
            await step(() => p.connect(arbiter).arbitrate(percent, "r"));
            await wait(await p.appealEnds());
            await step(() => p.finalizeArbitration());
            await settleAndCheck();
        });
    }
    it("a backer whose dispute the arbiter finds 90% unfounded pays 90% of the share and of the deposit", async function () {
        // b2 (30 locked, deposit 1.5) disputes; the arbiter finds the work 90% good
        await contested([b2]);
        await step(() => p.connect(arbiter).arbitrate(90, "r"));
        await wait(await p.appealEnds());
        await step(() => p.finalizeArbitration());
        const paid = await p.spentBy(b2.address);
        expect(paid).to.equal(E(27) + E(1.35));      // 90% of the share and 90% of the deposit
        // Still 1.65 better off than not disputing: the arbiter fee rate is what a jurisdiction sets
        // against disputes made in the hope of a split (docs/security.md)
        expect(E(30) - paid).to.equal(E(1.65));
        await settleAndCheck();
    });
    it("every backer disputes, ruled 50%", async function () {
        await contested([b1, b2, b3]);
        await step(() => p.connect(arbiter).arbitrate(50, "r"));
        await wait(await p.appealEnds());
        await step(() => p.finalizeArbitration());
        await settleAndCheck();
    });
    it("arbiter timeout", async function () {
        await contested([b2, b3]);
        await wait(await p.arbitrationDeadline());
        await step(() => p.arbitrationPeriodExpired());
        await settleAndCheck();
    });
    it("the DAO rules for a silent arbiter", async function () {
        await contested([b2, b3]);
        await wait((await p.disputeStarted()) + (await p.terms()).appealPeriod);
        await step(() => p.connect(timelock).daoOverrule(25, "dao"));
        await settleAndCheck();
    });
    it("the DAO overrules a ruling", async function () {
        await contested([b2, b3]);
        await step(() => p.connect(arbiter).arbitrate(80, "r"));
        await step(() => p.connect(timelock).daoOverrule(10, "dao"));
        await settleAndCheck();
    });
    it("ruled, with nobody calling the finalization: a withdrawal finds the ruling final", async function () {
        await contested([b2, b3]);
        await step(() => p.connect(arbiter).arbitrate(37, "r"));
        await wait(await p.appealEnds());
        await step(() => p.connect(b2).withdrawAsContributor());
        await settleAndCheck();
    });
    it("expired, with nobody calling the close", async function () {
        await step(() => P.sign(p, contractor));
        await wait(await p.deadline());
        await step(() => p.connect(b1).withdrawAsContributor());
        await settleAndCheck();
    });
    it("timed out, with nobody calling the close", async function () {
        await contested([b2, b3]);
        await wait(await p.arbitrationDeadline());
        await step(() => p.connect(b2).withdrawAsContributor());
        await settleAndCheck();
    });
    it("vetoed inside the dispute window, with a dispute filed", async function () {
        await declared([b2]);
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
    it("vetoed after the window, before anyone touched the project (lazy branch first)", async function () {
        await declared([b2]);
        await wait(await p.reviewEnds());
        expect(await p.reviewSettled()).to.equal(false);
        expect(await p.spentBy(b1.address)).to.equal(E(48)); // reported by the clock
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
    it("vetoed after the window with nothing disputed (the veto finds it closed)", async function () {
        await declared([]);
        await wait(await p.reviewEnds());
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
    it("vetoed once uncontested by the clock", async function () {
        await declared([b2]);
        await wait(await p.contestDeadline());
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
    it("vetoed during arbitration", async function () {
        await contested([b2, b3]);
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
    it("vetoed after the ruling, before it is final", async function () {
        await contested([b2, b3]);
        await step(() => p.connect(arbiter).arbitrate(70, "r"));
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
    it("vetoed after the contractor already withdrew the undisputed shares", async function () {
        await contested([b2]);
        await step(() => p.connect(contractor).withdrawAsContractor());
        await step(() => p.connect(timelock).daoVeto());
        await settleAndCheck();
    });
});
