const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../helpers/projects");
const { Stage } = P;

const E = (n) => ethers.parseEther(String(n));

/**
 * Contribution Pattern Tests
 *
 * Tests complex contribution patterns:
 * - Add -> withdraw -> add again
 * - Multiple contributions with different immediate percentages
 * - Add -> withdraw -> add -> add with immediate
 * - Multiple backers with interleaved operations
 *
 * A pattern is followed to the end of the project: every backer disputes their locked share, the
 * contractor contests and one ruling divides the shares and the arbiter fee. What each party receives
 * is computed here from what the pattern left locked, so a total that a withdrawal left wrong shows
 * up as a wrong payment or as money stuck in the project.
 */
describe("Contribution Pattern Tests", function () {
    let f, economy, token, timelock, author, contractor, arbiter, backer1, backer2, backer3;

    const ARBITRATION_FEE_BPS = 100n;
    const PLATFORM_FEE_BPS = 250n;
    const AUTHOR_FEE_BPS = 500n;
    const PROJECT_THRESHOLD = E(1000);

    const platformFee = (x) => x * PLATFORM_FEE_BPS / 10000n;
    const authorFee = (x) => (x - platformFee(x)) * AUTHOR_FEE_BPS / 10000n;
    // What the contractor receives of a payout of x
    const net = (x) => x - platformFee(x) - authorFee(x);
    // What the contractor receives of the immediate portions at signing: no platform fee is taken on
    // them, and the author's fee is computed on the whole amount
    const advance = (x) => x - x * AUTHOR_FEE_BPS / 10000n;
    // What a backer puts down to dispute a locked share
    const deposit = (locked) => locked * ARBITRATION_FEE_BPS / 10000n;
    const immediateOf = (amount, bps) => amount * bps / 10000n;
    const sum = (xs) => xs.reduce((a, b) => a + b, 0n);

    beforeEach(async function () {
        f = await P.economyFixture({
            arbitrationFeeBps: Number(ARBITRATION_FEE_BPS),
            platformFeeBps: Number(PLATFORM_FEE_BPS),
            authorFeeBps: Number(AUTHOR_FEE_BPS),
        });
        ({ economy, token, timelock } = f);
        [, , , , author, contractor, arbiter, backer1, backer2, backer3] = await ethers.getSigners();

        await economy.connect(timelock).setProjectThreshold(PROJECT_THRESHOLD);
        await f.rep.mint(author.address, PROJECT_THRESHOLD);

        for (const s of [backer1, backer2, backer3, contractor]) await token.transfer(s.address, E(100000));
    });

    const create = () => P.createProject(economy, { author, contractor, arbiter, token, name: "Test Project" });
    const held = async (project) => token.balanceOf(await project.getAddress());

    // The entry point without an immediate portion: everything is locked
    async function add(project, backer, amount) {
        await token.connect(backer).approve(await project.getAddress(), amount);
        return project.connect(backer).sendFunds(amount);
    }

    // What the backer receives from their withdrawal
    const withdraw = (project, backer) => P.gained(project, backer, () => project.connect(backer).withdrawAsContributor());

    // The contractor signs without putting anything down and is paid the immediate portions, less the
    // author's fee. The platform takes no fee on them.
    async function signFor(project, immediate) {
        expect(await P.gained(project, contractor, () => P.sign(project, contractor))).to.equal(advance(immediate));
        expect(await project.stage()).to.equal(Stage.Ongoing);
    }

    // Every backer disputes, the contractor contests and the arbiter's ruling stands. `shares` is what
    // each backer has locked, as [backer, locked]; every payment is checked against it.
    async function settleByRuling(project, shares, percent) {
        const disputed = sum(shares.map(([, locked]) => locked));
        const fee = sum(shares.map(([, locked]) => deposit(locked)));

        await project.connect(contractor).declareDone();
        for (const [backer, locked] of shares) {
            expect(await P.gained(project, backer, () => P.dispute(project, backer))).to.equal(-deposit(locked));
        }
        expect(await project.totalDisputed()).to.equal(disputed);
        expect(await project.arbitrationFee()).to.equal(fee);

        await P.passReview(project);
        expect(await P.gained(project, contractor, () => P.contest(project, contractor))).to.equal(-fee);
        expect(await project.stage()).to.equal(Stage.Dispute);

        await project.connect(arbiter).arbitrate(percent, "ruling");
        await time.increaseTo((await project.appealEnds()) + 1n);
        const contractorBefore = await token.balanceOf(contractor.address);
        expect(await P.gained(project, arbiter, () => project.connect(arbiter).finalizeArbitration()))
            .to.equal(fee - platformFee(fee));
        // The side that loses pays the arbiter: the contractor's deposit comes back in the proportion
        // the ruling gave them, pushed when the ruling becomes final
        expect((await token.balanceOf(contractor.address)) - contractorBefore).to.equal(fee * percent / 100n);
        expect(await project.stage()).to.equal(Stage.Closed);

        const toContractor = disputed * percent / 100n;
        if (toContractor === 0n) {
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
        } else {
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(toContractor));
        }
        for (const [backer, locked] of shares) {
            expect(await withdraw(project, backer))
                .to.equal(locked * (100n - percent) / 100n + deposit(locked) * (100n - percent) / 100n);
        }
    }

    describe("Add -> Withdraw -> Add Again Patterns", function () {

        it("a backer who adds, withdraws and adds again holds only the last contribution", async function () {
            const project = await create();

            await add(project, backer1, E(500));
            expect(await project.totalLocked()).to.equal(E(500));

            expect(await withdraw(project, backer1)).to.equal(E(500));
            expect(await project.totalLocked()).to.equal(0n);
            expect(await held(project)).to.equal(0n);

            await add(project, backer1, E(700));
            expect(await project.totalLocked()).to.equal(E(700));
            expect(await project.projectValue()).to.equal(E(700));

            expect(await withdraw(project, backer1)).to.equal(E(700));
            expect(await held(project)).to.equal(0n);
        });

        it("a withdrawal before signing returns the immediate portion too", async function () {
            const project = await create();

            await add(project, backer1, E(500));
            expect(await withdraw(project, backer1)).to.equal(E(500));

            await add(project, backer1, E(700));
            await P.fund(project, backer1, E(300), 1500);

            const immediate = immediateOf(E(300), 1500n); // 45
            expect(await project.totalImmediate()).to.equal(immediate);
            expect(await project.totalLocked()).to.equal(E(700) + E(300) - immediate);

            // Nothing was released yet: the whole of both contributions comes back, not just the locked part
            expect(await withdraw(project, backer1)).to.equal(E(700) + E(300));
            expect(await project.totalImmediate()).to.equal(0n);
            expect(await project.totalLocked()).to.equal(0n);
            expect(await held(project)).to.equal(0n);
        });

        // After add 500, withdraw, add 700, add 300 with 15% immediate: 45 immediate, 955 locked
        for (const percent of [50n, 0n, 100n]) {
            it(`a contribution rebuilt after a withdrawal is divided by a ${percent}% ruling on what is locked now`, async function () {
                const project = await create();

                await add(project, backer1, E(500));
                expect(await withdraw(project, backer1)).to.equal(E(500));
                await add(project, backer1, E(700));
                await P.fund(project, backer1, E(300), 1500);

                const immediate = immediateOf(E(300), 1500n);
                const locked = E(700) + E(300) - immediate;
                expect(await project.totalImmediate()).to.equal(immediate);
                expect(await project.totalLocked()).to.equal(locked);

                await signFor(project, immediate);
                await settleByRuling(project, [[backer1, locked]], percent);

                expect(await held(project)).to.equal(0n);
            });
        }
    });

    describe("Multiple Backers with Complex Patterns", function () {

        it("three backers with different add and withdraw patterns are each paid on their own locked share by a 67% ruling", async function () {
            const project = await create();

            // Backer1: add 1000, withdraw, add 500
            await add(project, backer1, E(1000));
            expect(await withdraw(project, backer1)).to.equal(E(1000));
            await add(project, backer1, E(500));

            // Backer2: add 300 with 20% immediate, add 200 with none
            await P.fund(project, backer2, E(300), 2000);
            await add(project, backer2, E(200));

            // Backer3: add 400, withdraw, add 600 with 10% immediate
            await add(project, backer3, E(400));
            expect(await withdraw(project, backer3)).to.equal(E(400));
            await P.fund(project, backer3, E(600), 1000);

            const immediate = immediateOf(E(300), 2000n) + immediateOf(E(600), 1000n); // 60 + 60
            const shares = [
                [backer1, E(500)],
                [backer2, E(300) - immediateOf(E(300), 2000n) + E(200)], // 440
                [backer3, E(600) - immediateOf(E(600), 1000n)],          // 540
            ];
            expect(await project.totalLocked()).to.equal(E(1480));
            expect(await project.totalImmediate()).to.equal(immediate);
            for (const [backer, locked] of shares) {
                expect((await project.contributions(backer.address)).locked).to.equal(locked);
            }

            await signFor(project, immediate);
            await settleByRuling(project, shares, 67n);

            expect(await held(project)).to.equal(0n);
        });

        it("a withdrawal between other backers' contributions leaves their shares untouched through a 33% ruling", async function () {
            const project = await create();

            await add(project, backer1, E(1000));
            await add(project, backer2, E(500));
            expect(await withdraw(project, backer1)).to.equal(E(1000));
            await P.fund(project, backer1, E(800), 2000);
            await P.fund(project, backer3, E(300), 1000);

            const immediate = immediateOf(E(800), 2000n) + immediateOf(E(300), 1000n); // 160 + 30
            const shares = [
                [backer1, E(800) - immediateOf(E(800), 2000n)], // 640
                [backer2, E(500)],
                [backer3, E(300) - immediateOf(E(300), 1000n)], // 270
            ];
            expect(await project.totalLocked()).to.equal(E(1410));
            expect(await project.totalImmediate()).to.equal(immediate);
            for (const [backer, locked] of shares) {
                expect((await project.contributions(backer.address)).locked).to.equal(locked);
            }

            await signFor(project, immediate);
            await settleByRuling(project, shares, 33n);

            expect(await held(project)).to.equal(0n);
        });

        it("a backer who withdraws an immediate contribution and returns with another is counted on the new one only", async function () {
            const project = await create();

            await add(project, backer1, E(500));
            await P.fund(project, backer2, E(500), 1000);
            await add(project, backer3, E(500));

            // Backer2 leaves with the whole contribution, immediate portion included
            expect(await withdraw(project, backer2)).to.equal(E(500));
            expect(await project.totalImmediate()).to.equal(0n);

            await P.fund(project, backer2, E(400), 2000);

            const immediate = immediateOf(E(400), 2000n); // 80
            const shares = [
                [backer1, E(500)],
                [backer2, E(400) - immediate], // 320
                [backer3, E(500)],
            ];
            expect(await project.totalLocked()).to.equal(E(1320));
            expect(await project.totalImmediate()).to.equal(immediate);

            await signFor(project, immediate);
            await settleByRuling(project, shares, 75n);

            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Multiple Add/Withdraw Cycles", function () {

        it("only the contribution left after three add and withdraw cycles is in the project", async function () {
            const project = await create();

            await add(project, backer1, E(100));
            expect(await withdraw(project, backer1)).to.equal(E(100));

            await add(project, backer1, E(200));
            expect(await withdraw(project, backer1)).to.equal(E(200));

            await P.fund(project, backer1, E(300), 1000);
            expect(await withdraw(project, backer1)).to.equal(E(300));

            // The contribution that stays
            await P.fund(project, backer1, E(1000), 2000);

            const immediate = immediateOf(E(1000), 2000n); // 200
            expect(await project.totalLocked()).to.equal(E(800));
            expect(await project.totalImmediate()).to.equal(immediate);
            expect(await project.projectValue()).to.equal(E(1000));
            expect(await held(project)).to.equal(E(1000));

            await signFor(project, immediate);
            await settleByRuling(project, [[backer1, E(800)]], 50n);

            expect(await held(project)).to.equal(0n);
        });

        it("four cycles with different immediate portions leave nothing behind for the fifth contribution", async function () {
            const project = await create();

            const cycles = [
                { amount: E(100), immediate: 0n },
                { amount: E(200), immediate: 500n },
                { amount: E(150), immediate: 1000n },
                { amount: E(300), immediate: 1500n },
            ];
            for (const { amount, immediate } of cycles) {
                if (immediate > 0n) await P.fund(project, backer1, amount, immediate);
                else await add(project, backer1, amount);
                expect(await withdraw(project, backer1)).to.equal(amount);
                expect(await project.totalImmediate()).to.equal(0n);
                expect(await project.totalLocked()).to.equal(0n);
            }

            // The contribution that stays
            await P.fund(project, backer1, E(250), 2000);

            const immediate = immediateOf(E(250), 2000n); // 50
            const locked = E(250) - immediate;
            expect(await project.totalLocked()).to.equal(locked);
            expect(await project.totalImmediate()).to.equal(immediate);

            await signFor(project, immediate);
            await settleByRuling(project, [[backer1, locked]], 77n);

            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Edge Cases with Contribution Patterns", function () {

        it("a contribution without an immediate portion replaced by one with 20% pays the contractor both parts on a 100% ruling", async function () {
            const project = await create();

            await add(project, backer1, E(1000));
            expect(await withdraw(project, backer1)).to.equal(E(1000));

            await P.fund(project, backer1, E(1000), 2000);
            expect(await project.totalLocked()).to.equal(E(800));
            expect(await project.totalImmediate()).to.equal(E(200));

            // 200 at signing and the 800 the ruling gives: the backer gets nothing back, deposit included.
            // The 200 advanced at signing does not count as spending, the locked 800 and the deposit do.
            await signFor(project, E(200));
            await settleByRuling(project, [[backer1, E(800)]], 100n);

            expect(await project.spentBy(backer1.address)).to.equal(E(800) + deposit(E(800)));
            expect(await held(project)).to.equal(0n);
        });

        it("amounts that are not round survive an add, withdraw and add pattern and a 47% ruling", async function () {
            const project = await create();

            const first = ethers.parseEther("123.456789");
            const second = ethers.parseEther("987.654321");

            await add(project, backer1, first);
            expect(await withdraw(project, backer1)).to.equal(first);

            await P.fund(project, backer1, second, 1337); // 13.37%

            const immediate = immediateOf(second, 1337n);
            const locked = second - immediate;
            expect(await project.totalImmediate()).to.equal(immediate);
            expect(await project.totalLocked()).to.equal(locked);

            await signFor(project, immediate);
            await settleByRuling(project, [[backer1, locked]], 47n);

            expect(await held(project)).to.equal(0n);
        });
    });
});
