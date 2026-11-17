const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("../helpers/projects");
const { DAY } = P;

/**
 * Comprehensive Withdrawal Tests
 *
 * Tests all withdrawal scenarios:
 * - Pre-signing (Open/Pending stages)
 * - Post-signing (after immediate released)
 * - Post-arbitration
 * - Multiple backers withdrawing
 */
describe("Comprehensive Withdrawal Tests", function () {
    let economy, testToken, timelock, author, contractor, arbiter, backer1, backer2;

    const ARBITRATION_FEE_BPS = 100n; // 1%
    const PLATFORM_FEE_BPS = 250n;
    const AUTHOR_FEE_BPS = 500n;
    const PROJECT_THRESHOLD = ethers.parseEther("1000");

    // What a backer puts down to dispute a locked share of x
    const deposit = (x) => (x * ARBITRATION_FEE_BPS) / 10000n;
    // What the contractor receives of a payout of x: the platform fee comes off first, the author fee off the rest
    const net = (x) => {
        const afterPlatform = x - (x * PLATFORM_FEE_BPS) / 10000n;
        return afterPlatform - (afterPlatform * AUTHOR_FEE_BPS) / 10000n;
    };

    const createERC20Project = () =>
        P.createProject(economy, { author, contractor, arbiter, token: testToken, name: "Test Project" });
    const createNativeProject = () =>
        P.createProject(economy, { author, contractor, arbiter, name: "Test Project" });

    const withdrawn = (project, backer) => P.gained(project, backer, () => project.connect(backer).withdrawAsContributor());
    const held = async (project) => P.balanceOf(project, await project.getAddress());

    // `backers` dispute, the contractor contests, the arbiter rules `percent` for the contractor and the
    // ruling becomes final. Returns what finalizing sent the contractor: their part of the contest deposit.
    async function ruled(project, backers, percent) {
        await P.toDispute(project, contractor, backers);
        await project.connect(arbiter).arbitrate(percent, "ruling_hash");
        await time.increaseTo((await project.appealEnds()) + 1n);
        return P.gained(project, contractor, () => project.finalizeArbitration(), false);
    }

    beforeEach(async function () {
        let rep;
        ({ economy, token: testToken, rep, timelock } = await P.economyFixture({
            arbitrationFeeBps: ARBITRATION_FEE_BPS,
            platformFeeBps: PLATFORM_FEE_BPS,
            authorFeeBps: AUTHOR_FEE_BPS,
            coolingOff: DAY,
        }));
        // The first four signers are the fixture's deployer, timelock, treasury and governor
        [, , , , author, contractor, arbiter, backer1, backer2] = await ethers.getSigners();

        await economy.connect(timelock).setProjectThreshold(PROJECT_THRESHOLD);
        await rep.mint(author.address, PROJECT_THRESHOLD);

        for (const s of [backer1, backer2, contractor]) {
            await testToken.transfer(s.address, ethers.parseEther("100000"));
        }
    });

    describe("Pre-Signing Withdrawals (Full Refund)", function () {

        it("a backer with nothing immediate takes everything back before signing", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await testToken.connect(backer1).approve(await project.getAddress(), amount);
            await project.connect(backer1).sendFunds(amount);

            expect(await withdrawn(project, backer1)).to.equal(amount);
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("a backer with 20% immediate takes everything back before signing", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await P.fund(project, backer1, amount, 2000n);

            // Nothing is released until the contractor signs, the immediate part included
            expect(await withdrawn(project, backer1)).to.equal(amount);
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("a withdrawal before signing takes the contribution out of the project's totals", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await P.fund(project, backer1, amount, 2000n);

            expect(await project.projectValue()).to.equal(amount);
            expect(await project.totalImmediate()).to.equal(ethers.parseEther("200"));
            expect(await project.totalLocked()).to.equal(ethers.parseEther("800"));

            await project.connect(backer1).withdrawAsContributor();

            expect(await project.projectValue()).to.equal(0);
            expect(await project.totalImmediate()).to.equal(0);
            expect(await project.totalLocked()).to.equal(0);
        });

        it("one backer's withdrawal leaves the other backers' contributions as they were", async function () {
            const project = await createERC20Project();
            const amount1 = ethers.parseEther("1000");
            const amount2 = ethers.parseEther("500");

            await P.fund(project, backer1, amount1);
            await P.fund(project, backer2, amount2);

            expect(await project.projectValue()).to.equal(amount1 + amount2);

            await project.connect(backer1).withdrawAsContributor();

            const contrib2 = await project.contributions(backer2.address);
            expect(contrib2.total).to.equal(amount2);
            expect(await project.projectValue()).to.equal(amount2);
        });

        it("a backer can't withdraw the same contribution twice", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await P.fund(project, backer1, amount);

            await project.connect(backer1).withdrawAsContributor();

            await expect(
                project.connect(backer1).withdrawAsContributor()
            ).to.be.revertedWith("No contributions to withdraw.");
        });
    });

    describe("Post-Signing Withdrawals (Immediate Lost)", function () {

        it("a backer gets only the locked part back when the contractor gives the work up", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");
            const immediateBps = 2000n; // 20%
            const immediate = (amount * immediateBps) / 10000n;
            const locked = amount - immediate;

            await P.fund(project, backer1, amount, immediateBps);
            await P.sign(project, contractor); // the immediate part leaves the project here

            await project.connect(contractor).reimburse();

            expect(await withdrawn(project, backer1)).to.equal(locked);
            expect(await held(project)).to.equal(0n);
        });

        it("a backer with nothing immediate gets everything back when the contractor gives the work up", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await P.fund(project, backer1, amount);
            await P.sign(project, contractor);

            await project.connect(contractor).reimburse();

            expect(await withdrawn(project, backer1)).to.equal(amount);
            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Post-Arbitration Withdrawals", function () {

        it("a ruling of 0% returns the disputing backer's whole share and deposit", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await P.fund(project, backer1, amount);
            await P.sign(project, contractor);

            // The contractor lost: the arbiter's fee is all of their contest deposit
            expect(await ruled(project, [backer1], 0)).to.equal(0n);

            expect(await withdrawn(project, backer1)).to.equal(amount + deposit(amount));
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            expect(await held(project)).to.equal(0n);
        });

        it("a ruling of 100% leaves the disputing backer nothing, the deposit included", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await P.fund(project, backer1, amount);
            await P.sign(project, contractor);

            // The contractor won: the contest deposit comes back whole, and the backer's pays the arbiter
            expect(await ruled(project, [backer1], 100)).to.equal(deposit(amount));

            expect(await withdrawn(project, backer1)).to.equal(0);
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(amount));
            expect(await held(project)).to.equal(0n);
        });

        it("a ruling of 50% returns half the disputing backer's share and half the deposit", async function () {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await P.fund(project, backer1, amount);
            await P.sign(project, contractor);

            expect(await ruled(project, [backer1], 50)).to.equal((deposit(amount) * 50n) / 100n);

            expect(await withdrawn(project, backer1)).to.equal((amount * 50n) / 100n + (deposit(amount) * 50n) / 100n);
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net((amount * 50n) / 100n));
            expect(await held(project)).to.equal(0n);
        });

        it("one ruling divides each disputing backer's locked share and deposit by the same percent", async function () {
            const project = await createERC20Project();

            // Backer1: 1000 at 0% immediate = 1000 locked
            // Backer2: 1000 at 20% immediate = 800 locked
            const amount1 = ethers.parseEther("1000");
            const amount2 = ethers.parseEther("1000");
            const locked1 = amount1;
            const locked2 = amount2 - (amount2 * 2000n) / 10000n; // 800
            const totalLocked = locked1 + locked2; // 1800

            await P.fund(project, backer1, amount1);
            await P.fund(project, backer2, amount2, 2000n);
            await P.sign(project, contractor);

            // The contractor matched both backers' deposits and gets half of that back
            const contestDeposit = deposit(locked1) + deposit(locked2);
            expect(await ruled(project, [backer1, backer2], 50)).to.equal((contestDeposit * 50n) / 100n);

            // Each backer's return follows their own locked amount: the immediate part was never in dispute
            const expected1 = (locked1 * 50n) / 100n + (deposit(locked1) * 50n) / 100n;
            const expected2 = (locked2 * 50n) / 100n + (deposit(locked2) * 50n) / 100n;

            expect(await withdrawn(project, backer1)).to.equal(expected1);
            expect(await withdrawn(project, backer2)).to.equal(expected2);

            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net((totalLocked * 50n) / 100n));

            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });
    });

    describe("Native Project Withdrawals", function () {

        it("a backer takes everything back before signing (native)", async function () {
            const project = await createNativeProject();
            const amount = ethers.parseEther("1");

            await project.connect(backer1).sendFunds({ value: amount });

            expect(await withdrawn(project, backer1)).to.equal(amount);
            expect(await ethers.provider.getBalance(await project.getAddress())).to.equal(0);
        });

        it("a ruling of 60% pays both sides and empties the project (native)", async function () {
            const project = await createNativeProject();
            const amount = ethers.parseEther("1");

            await project.connect(backer1).sendFunds({ value: amount });
            await P.sign(project, contractor);

            expect(await ruled(project, [backer1], 60)).to.equal((deposit(amount) * 60n) / 100n);

            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net((amount * 60n) / 100n));
            expect(await withdrawn(project, backer1)).to.equal((amount * 40n) / 100n + (deposit(amount) * 40n) / 100n);

            expect(await ethers.provider.getBalance(await project.getAddress())).to.equal(0);
        });
    });
});
