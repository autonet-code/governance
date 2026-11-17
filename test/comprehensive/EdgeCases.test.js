const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../helpers/projects");
const { Stage } = P;

const E = (n) => ethers.parseEther(String(n));

/**
 * Edge Case Tests
 *
 * Tests boundary conditions and edge cases:
 * - Rounding/precision issues
 * - Very small/large amounts
 * - Zero value scenarios
 * - Multiple contributions with different immediates
 */
describe("Edge Case Tests", function () {
    let f, economy, token, timelock, author, contractor, arbiter, backer1, backer2, backer3, backer4, backer5;

    const ARBITRATION_FEE_BPS = 100n;
    const PLATFORM_FEE_BPS = 250n;
    const AUTHOR_FEE_BPS = 500n;
    const PROJECT_THRESHOLD = E(1000);

    const platformFee = (x) => (x * PLATFORM_FEE_BPS + 9999n) / 10000n; // rounds up
    const authorFee = (x) => (x - platformFee(x)) * AUTHOR_FEE_BPS / 10000n;
    // What the contractor receives of a payout of x
    const net = (x) => x - platformFee(x) - authorFee(x);
    // What the contractor receives of the immediate portions at signing: no platform fee is taken on
    // them, and the author's fee is computed on the whole amount
    const advance = (x) => x - x * AUTHOR_FEE_BPS / 10000n;
    // What a backer puts down to dispute a locked share
    const deposit = (locked) => locked * ARBITRATION_FEE_BPS / 10000n;
    const sum = (xs) => xs.reduce((a, b) => a + b, 0n);

    beforeEach(async function () {
        f = await P.economyFixture({
            arbitrationFeeBps: Number(ARBITRATION_FEE_BPS),
            platformFeeBps: Number(PLATFORM_FEE_BPS),
            authorFeeBps: Number(AUTHOR_FEE_BPS),
        });
        ({ economy, token, timelock } = f);
        [, , , , author, contractor, arbiter, backer1, backer2, backer3, backer4, backer5] = await ethers.getSigners();

        await economy.connect(timelock).setProjectThreshold(PROJECT_THRESHOLD);
        await f.rep.mint(author.address, PROJECT_THRESHOLD);

        for (const s of [backer1, backer2, backer3, backer4, backer5, contractor]) {
            await token.transfer(s.address, E(100000));
        }
    });

    const createERC20Project = (o = {}) =>
        P.createProject(economy, { author, contractor, arbiter, token, name: "Test Project", ...o });
    const createNativeProject = () => P.createProject(economy, { author, contractor, arbiter, name: "Test Project" });
    const held = async (project) => P.balanceOf(project, await project.getAddress());

    // The ERC20 entry point without an immediate portion: everything is locked
    async function add(project, backer, amount) {
        const t = await P.tokenOf(project);
        await t.connect(backer).approve(await project.getAddress(), amount);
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
    // each backer has locked, as [backer, locked]; every payment is checked against it. Returns what
    // the rounded-down divisions leave in the project.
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
        const contractorBefore = await P.balanceOf(project, contractor);
        expect(await P.gained(project, arbiter, () => project.connect(arbiter).finalizeArbitration()))
            .to.equal(fee - platformFee(fee));
        // The side that loses pays the arbiter: the contractor's deposit comes back in the proportion
        // the ruling gave them, pushed when the ruling becomes final
        const depositToContractor = fee * percent / 100n;
        expect((await P.balanceOf(project, contractor)) - contractorBefore).to.equal(depositToContractor);
        expect(await project.stage()).to.equal(Stage.Closed);

        const toContractor = disputed * percent / 100n;
        if (toContractor === 0n) {
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
        } else {
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(toContractor));
        }
        let toBackers = 0n, depositsToBackers = 0n;
        for (const [backer, locked] of shares) {
            const share = locked * (100n - percent) / 100n;
            const depositBack = deposit(locked) * (100n - percent) / 100n;
            expect(await withdraw(project, backer)).to.equal(share + depositBack);
            toBackers += share;
            depositsToBackers += depositBack;
        }
        // Two fees were put down and one went to the arbiter
        return (disputed - toContractor - toBackers) + (fee - depositToContractor - depositsToBackers);
    }

    describe("Rounding Edge Cases", function () {

        it("a 33% ruling on 999 tokens pays both sides to the last unit", async function () {
            const project = await createERC20Project();
            const amount = E(999);

            await add(project, backer1, amount);
            await signFor(project, 0n);

            const dust = await settleByRuling(project, [[backer1, amount]], 33n);

            expect(dust).to.equal(0n);
            expect(await held(project)).to.equal(0n);
        });

        it("a 33% ruling divides three backers' unequal shares without a remainder", async function () {
            const project = await createERC20Project();
            const shares = [[backer1, E(400)], [backer2, E(300)], [backer3, E(300)]];

            for (const [backer, amount] of shares) await add(project, backer, amount);
            expect(await project.totalLocked()).to.equal(E(1000));
            await signFor(project, 0n);

            const dust = await settleByRuling(project, shares, 33n);

            expect(dust).to.equal(0n);
            expect(await held(project)).to.equal(0n);
        });

        it("a 47% ruling divides five backers' shares each on its own amount", async function () {
            const project = await createERC20Project();
            const shares = [[backer1, E(123)], [backer2, E(456)], [backer3, E(789)], [backer4, E(321)], [backer5, E(654)]];

            for (const [backer, amount] of shares) await add(project, backer, amount);
            expect(await project.totalLocked()).to.equal(E(2343));
            await signFor(project, 0n);

            const dust = await settleByRuling(project, shares, 47n);

            expect(dust).to.equal(0n);
            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Multiple Contributions with Different Immediates", function () {

        it("a backer with contributions at 0% and 20% immediate gets both back in full before signing", async function () {
            const project = await createERC20Project();

            // Withdrawing a contribution made in parts with different immediate portions once underflowed
            const amount1 = E(1000);
            const amount2 = E(500);
            const immediateBps2 = 2000n;

            await add(project, backer1, amount1);
            await P.fund(project, backer1, amount2, immediateBps2);

            const expectedImmediate = (amount2 * immediateBps2) / 10000n;
            const expectedLocked = amount1 + amount2 - expectedImmediate;
            expect(await project.totalImmediate()).to.equal(expectedImmediate);
            expect(await project.totalLocked()).to.equal(expectedLocked);

            expect(await withdraw(project, backer1)).to.equal(amount1 + amount2);

            expect(await project.totalImmediate()).to.equal(0n);
            expect(await project.totalLocked()).to.equal(0n);
            expect(await held(project)).to.equal(0n);
        });

        it("three contributions at 0%, 10% and 20% immediate from one backer add up per portion", async function () {
            const project = await createERC20Project();

            await add(project, backer1, E(1000));
            await P.fund(project, backer1, E(1000), 1000);
            await P.fund(project, backer1, E(1000), 2000);

            // Immediate 0 + 100 + 200, locked 1000 + 900 + 800
            expect(await project.totalLocked()).to.equal(E(2700));
            expect(await project.totalImmediate()).to.equal(E(300));
            const own = await project.contributions(backer1.address);
            expect([own.total, own.immediate, own.locked]).to.deep.equal([E(3000), E(300), E(2700)]);

            expect(await withdraw(project, backer1)).to.equal(E(3000));
            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Very Small Contributions", function () {

        it("a contribution of the smallest unit is taken and returned", async function () {
            const project = await createERC20Project();

            await add(project, backer1, 1n);
            expect(await project.projectValue()).to.equal(1n);

            expect(await withdraw(project, backer1)).to.equal(1n);
            expect(await held(project)).to.equal(0n);
        });

        it("five backers contributing 10 units each all get them back", async function () {
            const project = await createERC20Project();
            const amount = 10n;
            const signers = [backer1, backer2, backer3, backer4, backer5];

            for (const signer of signers) await add(project, signer, amount);
            expect(await project.projectValue()).to.equal(amount * 5n);

            for (const signer of signers) expect(await withdraw(project, signer)).to.equal(amount);
            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Large Contributions", function () {

        it("a contribution of a token's whole supply is taken and returned", async function () {
            const largeToken = await (await ethers.getContractFactory("TestToken")).deploy();
            const amount = await largeToken.totalSupply();
            expect(amount).to.equal(E(1000000));
            const project = await createERC20Project({ token: largeToken, name: "Large Project" });

            await largeToken.transfer(backer1.address, amount);
            await add(project, backer1, amount);
            expect(await project.projectValue()).to.equal(amount);
            expect(await held(project)).to.equal(amount);

            expect(await withdraw(project, backer1)).to.equal(amount);
            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Zero Value Edge Cases", function () {

        it("a contribution of nothing is refused", async function () {
            const project = await createERC20Project();

            await expect(add(project, backer1, 0n)).to.be.revertedWith("Amount must be greater than zero.");
        });

        it("a 0% ruling returns the backer's share and deposit and leaves the contractor nothing to withdraw", async function () {
            const project = await createERC20Project();
            const amount = E(1000);

            await add(project, backer1, amount);
            await signFor(project, 0n);

            // Checks that the contractor's withdrawal reverts, that none of their deposit returns (the
            // side that loses pays the arbiter) and that the backer gets 1000 and the whole deposit
            const dust = await settleByRuling(project, [[backer1, amount]], 0n);

            expect(dust).to.equal(0n);
            expect(await project.spentBy(backer1.address)).to.equal(0n);
            expect(await project.availableToContractor()).to.equal(0n);
            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Contribution Timing Edge Cases", function () {

        it("a contribution after the contractor signed is refused", async function () {
            const project = await createERC20Project();
            const amount = E(1000);

            await add(project, backer1, amount);
            await signFor(project, 0n);

            await expect(add(project, backer2, amount))
                .to.be.revertedWith("Funding is only allowed when the project is in 'open' or 'pending' stage.");
            await expect(P.fund(project, backer2, amount, 1000))
                .to.be.revertedWith("Funding is only allowed when the project is in 'open' or 'pending' stage.");
        });
    });

    describe("Native Project Edge Cases", function () {

        it("a native contribution of 1 wei is taken and returned", async function () {
            const project = await createNativeProject();

            await project.connect(backer1).sendFunds({ value: 1n });
            expect(await project.projectValue()).to.equal(1n);

            expect(await withdraw(project, backer1)).to.equal(1n);
            expect(await held(project)).to.equal(0n);
        });

        it("a 73% ruling on an amount with 18 significant digits leaves only what the divisions round off", async function () {
            const project = await createNativeProject();
            const amount = ethers.parseEther("0.123456789012345678");

            await project.connect(backer1).sendFunds({ value: amount });
            await signFor(project, 0n);

            const dust = await settleByRuling(project, [[backer1, amount]], 73n);

            // The share and the deposit are each divided between two sides, rounding down both times:
            // 1 wei of the share and 1 wei of the deposits stay behind
            expect(dust).to.equal(2n);
            expect(await held(project)).to.equal(2n);
        });
    });

    describe("Disputed Share Edge Cases", function () {

        it("only the locked portion can be disputed, and the deposit is computed on it", async function () {
            const project = await createERC20Project();
            const amount = E(1000);

            // Backer1: 1000 at 0% = 1000 locked. Backer2: 1000 at 20% = 800 locked
            await add(project, backer1, amount);
            await P.fund(project, backer2, amount, 2000);
            expect(await project.totalLocked()).to.equal(E(1800));

            await signFor(project, E(200));
            await project.connect(contractor).declareDone();

            await expect(P.dispute(project, backer1)).to.emit(project, "ShareDisputed")
                .withArgs(backer1.address, E(1000), E(10));
            const before = await token.balanceOf(backer2.address);
            await expect(P.dispute(project, backer2)).to.emit(project, "ShareDisputed")
                .withArgs(backer2.address, E(800), E(8));
            expect((await token.balanceOf(backer2.address)) - before).to.equal(-E(8));

            expect(await project.totalDisputed()).to.equal(E(1800));
            expect(await project.arbitrationFee()).to.equal(E(18));
            expect(await project.depositOf(backer1.address)).to.equal(E(10));
            expect(await project.depositOf(backer2.address)).to.equal(E(8));

            // The contractor concedes: backer2 gets the locked 800 and the deposit back. The 200 paid
            // at signing was never in dispute and does not count as spending, so nothing is spent.
            await time.increaseTo((await project.contestDeadline()) + 1n);
            expect(await withdraw(project, backer2)).to.equal(E(800) + E(8));
            expect(await project.spentBy(backer2.address)).to.equal(0n);
            expect(await withdraw(project, backer1)).to.equal(E(1000) + E(10));
            expect(await project.spentBy(backer1.address)).to.equal(0n);
            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Double Operation Prevention", function () {

        it("a backer who withdrew before signing can't withdraw again", async function () {
            const project = await createERC20Project();
            const amount = E(1000);

            await add(project, backer1, amount);
            expect(await withdraw(project, backer1)).to.equal(amount);

            await expect(project.connect(backer1).withdrawAsContributor())
                .to.be.revertedWith("No contributions to withdraw.");
        });

        it("a backer can't dispute their share twice", async function () {
            const project = await createERC20Project();

            // Two backers, so one dispute leaves half of the project undisputed
            await add(project, backer1, E(1000));
            await add(project, backer2, E(1000));
            await signFor(project, 0n);
            await project.connect(contractor).declareDone();

            await P.dispute(project, backer1);
            expect(await project.totalDisputed()).to.equal(E(1000));
            expect(await project.arbitrationFee()).to.equal(E(10));

            // The second attempt is refused and takes no second deposit
            const before = await token.balanceOf(backer1.address);
            await expect(P.dispute(project, backer1)).to.be.revertedWith("Share already disputed");
            expect(await token.balanceOf(backer1.address)).to.equal(before);

            expect(await project.totalDisputed()).to.equal(E(1000));
            expect(await project.arbitrationFee()).to.equal(E(10));
            expect(await project.depositOf(backer1.address)).to.equal(E(10));
            expect(await held(project)).to.equal(E(2000) + E(10));
        });

        it("the contractor can't sign twice", async function () {
            const project = await createERC20Project();

            await add(project, backer1, E(1000));
            await signFor(project, 0n);

            await expect(project.connect(contractor).signContract())
                .to.be.revertedWith("The project can only be signed while in `pending` stage.");
        });
    });
});
