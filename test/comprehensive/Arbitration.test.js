const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployClone } = require("../helpers/clones");
const P = require("../helpers/projects");
const { Stage, DAY } = P;

/**
 * Comprehensive Arbitration Tests
 *
 * Tests all arbitration scenarios:
 * - All ruling percentages (0, 1, 25, 33, 50, 67, 75, 99, 100)
 * - Fund distribution after ruling
 * - Arbiter fee payment
 * - Zero balance invariant
 */
describe("Comprehensive Arbitration Tests", function () {
    let economy, nativeProjectImpl, erc20ProjectImpl, testToken, mockRepToken, mockGovernor;
    let deployer, timelock, registry, author, contractor, arbiter, backer1, backer2, backer3;

    const ARBITRATION_FEE_BPS = 100n; // 1%
    const PLATFORM_FEE_BPS = 250n;
    const AUTHOR_FEE_BPS = 500n;
    const PROJECT_THRESHOLD = ethers.parseEther("1000");
    const ARBITRATION_TIMEOUT = 30n * BigInt(DAY); // the Economy's default

    const platformFee = (x) => x * PLATFORM_FEE_BPS / 10000n;
    // What the contractor receives of a payout of x: the platform fee first, the author fee on the rest
    const net = (x) => {
        const remainder = x - platformFee(x);
        return remainder - remainder * AUTHOR_FEE_BPS / 10000n;
    };
    // What a backer puts down to dispute a locked share
    const deposit = (locked) => locked * ARBITRATION_FEE_BPS / 10000n;

    const createERC20Project = () =>
        P.createProject(economy, { author, contractor, arbiter, token: testToken, name: "Test Project" });
    const createNativeProject = () =>
        P.createProject(economy, { author, contractor, arbiter, name: "Test Project" });

    const held = async (project) => P.balanceOf(project, await project.getAddress());

    // backer1 funds the project and the contractor signs
    async function setupAndSign(project, amount, immediateBps = 0n) {
        await P.fund(project, backer1, amount, immediateBps);
        await P.sign(project, contractor);

        const immediate = (amount * immediateBps) / 10000n;
        const locked = amount - immediate;
        return { immediate, locked, arbitrationFee: deposit(locked) };
    }

    // The backers dispute, the contractor contests, the arbiter rules and the appeal period passes
    async function disputeAndRule(project, percent, backers = [backer1]) {
        await P.toDispute(project, contractor, backers);
        await project.connect(arbiter).arbitrate(percent, "ruling_hash");
        await time.increaseTo((await project.appealEnds()) + 1n);
    }

    async function disputeAndArbitrate(project, percent, backers = [backer1]) {
        await disputeAndRule(project, percent, backers);
        await project.finalizeArbitration();
    }

    beforeEach(async function () {
        [deployer, timelock, registry, author, contractor, arbiter, backer1, backer2, backer3] = await ethers.getSigners();

        const NativeProjectImpl = await ethers.getContractFactory("NativeProject");
        nativeProjectImpl = await NativeProjectImpl.deploy();
        const ERC20ProjectImpl = await ethers.getContractFactory("ERC20Project");
        erc20ProjectImpl = await ERC20ProjectImpl.deploy();
        economy = await deployClone("Economy", ARBITRATION_FEE_BPS);
        const TestToken = await ethers.getContractFactory("TestToken");
        testToken = await TestToken.deploy();
        const MockRepToken = await ethers.getContractFactory("MockRepToken");
        mockRepToken = await MockRepToken.deploy();
        const MockGovernor = await ethers.getContractFactory("MockGovernor");
        mockGovernor = await MockGovernor.deploy();

        await economy.connect(deployer).setImplementations(
            await nativeProjectImpl.getAddress(),
            await erc20ProjectImpl.getAddress()
        );
        await economy.connect(deployer).setDaoAddresses(
            timelock.address, registry.address, await mockGovernor.getAddress(), await mockRepToken.getAddress()
        );

        await economy.connect(timelock).setProjectThreshold(PROJECT_THRESHOLD);
        await economy.connect(timelock).setPlatformFee(PLATFORM_FEE_BPS);
        await economy.connect(timelock).setAuthorFee(AUTHOR_FEE_BPS);

        await mockRepToken.mint(author.address, PROJECT_THRESHOLD);

        await testToken.connect(deployer).transfer(backer1.address, ethers.parseEther("100000"));
        await testToken.connect(deployer).transfer(backer2.address, ethers.parseEther("100000"));
        await testToken.connect(deployer).transfer(backer3.address, ethers.parseEther("100000"));
        await testToken.connect(deployer).transfer(contractor.address, ethers.parseEther("100000"));
    });

    describe("All Ruling Percentages", function() {

        const rulingPercentages = [0, 1, 25, 33, 50, 67, 75, 99, 100];

        rulingPercentages.forEach(percent => {
            it(`divides the disputed share and both deposits by a ${percent}% ruling, with zero balance after`, async function() {
                const project = await createERC20Project();
                const amount = ethers.parseEther("1000");
                const p = BigInt(percent);

                const { locked, arbitrationFee } = await setupAndSign(project, amount);
                await disputeAndRule(project, percent);

                // The contractor matched the backer's deposit; finalizing pushes back the part of it
                // the ruling doesn't charge them
                expect(await P.gained(project, contractor, () => project.connect(backer2).finalizeArbitration(), false))
                    .to.equal(arbitrationFee * p / 100n);
                expect(await project.disputeResolution()).to.equal(p);

                // The contractor's part of the disputed share, taxed like any payout
                const contractorPool = (locked * p) / 100n;
                if (percent > 0) {
                    expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                        .to.equal(net(contractorPool));
                } else {
                    await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
                }

                // The backer: the rest of the share, and the part of the deposit the ruling leaves them
                const backerBack = (locked * (100n - p)) / 100n + (arbitrationFee * (100n - p)) / 100n;
                expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                    .to.equal(backerBack);

                // KEY INVARIANT: Zero balance
                expect(await held(project)).to.equal(0);
            });
        });
    });

    describe("Arbitration with Immediate Release", function() {

        it("handles arbitration when an immediate portion was released at signing", async function() {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");
            const immediateBps = 2000n; // 20%

            const { immediate, locked, arbitrationFee } = await setupAndSign(project, amount, immediateBps);

            // The immediate portion left at signing; only the locked part can be disputed
            expect(await project.immediateReleased()).to.equal(immediate);
            expect(await held(project)).to.equal(locked);

            await disputeAndArbitrate(project, 50);
            expect(await project.totalDisputed()).to.equal(locked);

            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(locked * 50n / 100n));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(locked * 50n / 100n + arbitrationFee * 50n / 100n);

            // Zero balance
            expect(await held(project)).to.equal(0);
        });

        it("calculates shares and deposits from the locked amount (not the total contribution)", async function() {
            const project = await createERC20Project();

            // Backer1: 1000 at 0% = 1000 locked
            // Backer2: 1000 at 20% = 800 locked
            const amount = ethers.parseEther("1000");
            await P.fund(project, backer1, amount);
            await P.fund(project, backer2, amount, 2000n);

            const locked1 = amount;
            const locked2 = amount - (amount * 2000n) / 10000n;

            await P.sign(project, contractor);

            // 0% ruling - all to backers
            await disputeAndArbitrate(project, 0, [backer1, backer2]);

            expect(await project.depositOf(backer1.address)).to.equal(deposit(locked1));
            expect(await project.depositOf(backer2.address)).to.equal(deposit(locked2));
            expect(await project.arbitrationFee()).to.equal(deposit(locked1) + deposit(locked2));

            // Each gets the locked share back with the whole deposit: the contractor lost and pays the fee
            const expected1 = locked1 + deposit(locked1);
            const expected2 = locked2 + deposit(locked2);

            const got1 = await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor());
            const got2 = await P.gained(project, backer2, () => project.connect(backer2).withdrawAsContributor());

            // Backer1 gets more than backer2 (1000 locked against 800)
            expect(got1).to.equal(expected1);
            expect(got2).to.equal(expected2);
            expect(got1).to.be.gt(got2);

            // Zero balance (0% ruling = contractor gets nothing, so no withdraw needed)
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            expect(await held(project)).to.equal(0);
        });
    });

    describe("Arbiter Fee Payment", function() {

        it("pays the arbiter the arbitration fee minus the platform fee", async function() {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            const { arbitrationFee } = await setupAndSign(project, amount);

            const arbiterBalanceBefore = await testToken.balanceOf(arbiter.address);
            const registryBalanceBefore = await testToken.balanceOf(registry.address);

            await disputeAndArbitrate(project, 50);

            // The fee is the backers' deposits, not the two sides' deposits together
            expect(await project.arbitrationFee()).to.equal(arbitrationFee);
            const arbiterNet = arbitrationFee - platformFee(arbitrationFee);
            expect((await testToken.balanceOf(arbiter.address)) - arbiterBalanceBefore).to.equal(arbiterNet);
            expect((await testToken.balanceOf(registry.address)) - registryBalanceBefore).to.equal(platformFee(arbitrationFee));
        });

        it("marks the fee as charged once the ruling is final, not before", async function() {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await setupAndSign(project, amount);
            await disputeAndRule(project, 50);

            // An open ruling has charged nobody yet: a veto would still return the deposits in full
            expect(await project.feeCharged()).to.equal(false);
            await project.finalizeArbitration();

            expect(await project.feeCharged()).to.equal(true);
        });
    });

    describe("Arbitration Timeout", function() {

        it("lets anyone close the project after the arbitration timeout, with shares and deposits returned and no fee", async function() {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            const { locked, arbitrationFee } = await setupAndSign(project, amount);

            // Enter dispute
            await P.toDispute(project, contractor, [backer1]);
            const deadline = BigInt(await time.latest()) + ARBITRATION_TIMEOUT;
            expect(await project.arbitrationDeadline()).to.equal(deadline);

            // The last moment of the timeout is still the arbiter's
            await time.setNextBlockTimestamp(deadline);
            await expect(project.arbitrationPeriodExpired()).to.be.revertedWith("Arbitration period has not expired yet");

            // Anyone can call arbitrationPeriodExpired, which pushes the contractor's deposit back
            expect(await P.gained(project, contractor, () => project.connect(backer2).arbitrationPeriodExpired(), false))
                .to.equal(arbitrationFee);

            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(locked + arbitrationFee);
            expect(await testToken.balanceOf(arbiter.address)).to.equal(0);
            expect(await testToken.balanceOf(registry.address)).to.equal(0);
            expect(await held(project)).to.equal(0);
        });

        it("does not allow arbitration after the project closed via timeout", async function() {
            const project = await createERC20Project();
            const amount = ethers.parseEther("1000");

            await setupAndSign(project, amount);
            await P.toDispute(project, contractor, [backer1]);

            await time.increase(ARBITRATION_TIMEOUT + 1n);
            await project.arbitrationPeriodExpired();

            await expect(
                project.connect(arbiter).arbitrate(50, "ruling_hash")
            ).to.be.revertedWith("Arbitration can only occur if the project is in dispute.");
        });
    });

    describe("Native Project Arbitration", function() {

        it("handles native project arbitration with zero balance", async function() {
            const project = await createNativeProject();
            const amount = ethers.parseEther("1");

            const { locked, arbitrationFee } = await setupAndSign(project, amount);

            await disputeAndRule(project, 50);
            // Both deposits are in the project until the ruling is final
            expect(await held(project)).to.equal(locked + 2n * arbitrationFee);

            const arbiterGain = await P.gained(project, arbiter, async () => {
                const before = await P.balanceOf(project, contractor);
                const tx = await project.connect(arbiter).finalizeArbitration();
                await tx.wait();
                expect((await P.balanceOf(project, contractor)) - before).to.equal(arbitrationFee * 50n / 100n);
                return tx;
            });
            expect(arbiterGain).to.equal(arbitrationFee - platformFee(arbitrationFee));

            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(locked * 50n / 100n));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(locked * 50n / 100n + arbitrationFee * 50n / 100n);

            expect(await held(project)).to.equal(0);
        });
    });

    describe("Multiple Backers Arbitration", function() {

        it("gives each of 3 backers their part of their own share after a 33% ruling", async function() {
            const project = await createERC20Project();

            const amount1 = ethers.parseEther("300");
            const amount2 = ethers.parseEther("300");
            const amount3 = ethers.parseEther("400");
            const totalLocked = amount1 + amount2 + amount3;

            await P.fund(project, backer1, amount1);
            await P.fund(project, backer2, amount2);
            await P.fund(project, backer3, amount3);

            await P.sign(project, contractor);

            // 33% ruling over all three shares
            await disputeAndArbitrate(project, 33, [backer1, backer2, backer3]);
            expect(await project.totalDisputed()).to.equal(totalLocked);
            expect(await project.arbitrationFee()).to.equal(deposit(amount1) + deposit(amount2) + deposit(amount3));

            // All withdraw
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(totalLocked * 33n / 100n));
            for (const [backer, amount] of [[backer1, amount1], [backer2, amount2], [backer3, amount3]]) {
                expect(await P.gained(project, backer, () => project.connect(backer).withdrawAsContributor()))
                    .to.equal(amount * 67n / 100n + deposit(amount) * 67n / 100n);
            }

            expect(await held(project)).to.equal(0);
        });

        it("handles 5 backers with varying amounts and a 67% ruling", async function() {
            const project = await createERC20Project();

            const amounts = [
                ethers.parseEther("100"),
                ethers.parseEther("200"),
                ethers.parseEther("300"),
                ethers.parseEther("150"),
                ethers.parseEther("250"),
            ];
            const signers = [backer1, backer2, backer3, deployer, timelock];
            const totalLocked = amounts.reduce((a, b) => a + b, 0n);

            // Give tokens to all backers
            for (let i = 0; i < 5; i++) {
                await testToken.connect(deployer).transfer(signers[i].address, amounts[i] * 2n);
                await P.fund(project, signers[i], amounts[i]);
            }

            await P.sign(project, contractor);

            // 67% ruling
            await disputeAndArbitrate(project, 67, signers);

            // All withdraw
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(totalLocked * 67n / 100n));
            for (let i = 0; i < 5; i++) {
                expect(await P.gained(project, signers[i], () => project.connect(signers[i]).withdrawAsContributor()))
                    .to.equal(amounts[i] * 33n / 100n + deposit(amounts[i]) * 33n / 100n);
            }

            expect(await held(project)).to.equal(0);
        });
    });
});
