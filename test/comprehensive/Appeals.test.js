const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployClone } = require("../helpers/clones");
const P = require("../helpers/projects");
const { Stage } = P;

/**
 * Comprehensive Appeals Tests
 *
 * What happens to a dispute once it reaches the arbiter:
 * - Finalization of the ruling after the appeal period
 * - DAO overrule
 * - DAO veto
 * - The contractor's contest deposit
 */
describe("Comprehensive Appeals Tests", function () {
    let economy, nativeProjectImpl, erc20ProjectImpl, testToken, mockRepToken, mockGovernor;
    let deployer, timelock, registry, author, contractor, arbiter, backer1, backer2, backer3;

    const ARBITRATION_FEE_BPS = 100n; // 1%
    const PLATFORM_FEE_BPS = 250n;
    const AUTHOR_FEE_BPS = 500n;
    const PROJECT_THRESHOLD = ethers.parseEther("1000");
    const AMOUNT = ethers.parseEther("1000");
    // What backer1 puts down to dispute, and the contractor matches to contest
    const DEPOSIT = AMOUNT * ARBITRATION_FEE_BPS / 10000n;

    const platformFee = (x) => x * PLATFORM_FEE_BPS / 10000n;
    // What the contractor receives of a payout of x: the platform fee first, the author fee on the rest
    const net = (x) => {
        const remainder = x - platformFee(x);
        return remainder - remainder * AUTHOR_FEE_BPS / 10000n;
    };

    // An ERC20 project that backer1 alone funds, all of it locked, signed by the contractor
    async function signedProject() {
        const project = await P.createProject(economy, { author, contractor, arbiter, token: testToken, name: "Test Project" });
        await P.fund(project, backer1, AMOUNT);
        await P.sign(project, contractor);
        return project;
    }

    // The contractor declares the work done, backer1 disputes all of it and the contractor contests
    async function disputedProject() {
        const project = await signedProject();
        await P.toDispute(project, contractor, [backer1]);
        expect(await project.stage()).to.equal(Stage.Dispute);
        return project;
    }

    const held = async (project) => testToken.balanceOf(await project.getAddress());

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
        await mockRepToken.mint(backer1.address, PROJECT_THRESHOLD);

        await testToken.connect(deployer).transfer(backer1.address, ethers.parseEther("100000"));
        await testToken.connect(deployer).transfer(backer2.address, ethers.parseEther("100000"));
        await testToken.connect(deployer).transfer(contractor.address, ethers.parseEther("100000"));
    });

    describe("Appeal Finalization (No DAO Action)", function() {

        it("finalizes with the arbiter's ruling after the appeal period expires", async function() {
            const project = await disputedProject();

            await project.connect(arbiter).arbitrate(30, "ruling_hash");

            expect(await project.stage()).to.equal(Stage.Appealable);
            expect(await project.originalDisputeResolution()).to.equal(30);

            await time.increaseTo((await project.appealEnds()) + 1n);
            // Finalizing pushes the contractor the part of the contest deposit the ruling leaves them
            expect(await P.gained(project, contractor, () => project.connect(backer2).finalizeArbitration(), false))
                .to.equal(DEPOSIT * 30n / 100n);

            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.disputeResolution()).to.equal(30);
            expect(await project.ruling_hash()).to.equal("ruling_hash");

            // 30% of the disputed share to the contractor, the rest and 70% of the deposit back to the backer
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(AMOUNT * 30n / 100n));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(AMOUNT * 70n / 100n + DEPOSIT * 70n / 100n);

            expect(await held(project)).to.equal(0);
        });

        it("does not finalize before the appeal period ends", async function() {
            const project = await disputedProject();

            await project.connect(arbiter).arbitrate(30, "ruling_hash");

            await expect(
                project.finalizeArbitration()
            ).to.be.revertedWith("Appeal/Finalization period has not ended yet");

            // The last moment of the appeal period still belongs to the DAO
            await time.setNextBlockTimestamp(await project.appealEnds());
            await expect(
                project.finalizeArbitration()
            ).to.be.revertedWith("Appeal/Finalization period has not ended yet");
            expect(await project.stage()).to.equal(Stage.Appealable);
        });
    });

    describe("DAO Overrule", function() {

        it("lets the DAO overrule with a different percentage", async function() {
            const project = await disputedProject();

            await project.connect(arbiter).arbitrate(30, "ruling_hash");

            // The overrule proposal executes while the ruling is open: 70% instead of 30%
            expect(await P.gained(project, contractor, () => project.connect(timelock).daoOverrule(70, "new_ruling"), false))
                .to.equal(DEPOSIT * 70n / 100n);

            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.disputeResolution()).to.equal(70);
            expect(await project.ruling_hash()).to.equal("new_ruling");
            // The arbiter ruled, so the fee is still theirs
            expect(await testToken.balanceOf(arbiter.address)).to.equal(DEPOSIT - platformFee(DEPOSIT));

            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(AMOUNT * 70n / 100n));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(AMOUNT * 30n / 100n + DEPOSIT * 30n / 100n);

            expect(await held(project)).to.equal(0);
        });

        it("does not let anyone but the timelock overrule", async function() {
            const project = await disputedProject();

            await project.connect(arbiter).arbitrate(30, "ruling_hash");

            await expect(
                project.connect(backer1).daoOverrule(70, "new_ruling")
            ).to.be.revertedWith("Only the DAO Timelock can overrule");
        });

        it("does not allow an overrule after the appeal window closes", async function() {
            const project = await disputedProject();

            await project.connect(arbiter).arbitrate(30, "ruling_hash");

            await time.increaseTo((await project.appealEnds()) + 1n);
            await expect(
                project.connect(timelock).daoOverrule(70, "new_ruling")
            ).to.be.revertedWith("DAO can only overrule an open ruling or a silent arbiter");
        });
    });

    describe("DAO Veto", function() {

        it("lets the DAO veto and returns all funds to backers, less the platform fee", async function() {
            const project = await signedProject();

            // Veto while the work is ongoing, before anything is declared or disputed
            await project.connect(timelock).daoVeto();

            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.disputeResolution()).to.equal(0); // 0% to contractor = 100% to backers

            // Nothing was immediate, so the whole contribution was still locked: it comes back less
            // the platform fee, which goes to the treasury
            expect(await testToken.balanceOf(registry.address)).to.equal(platformFee(AMOUNT));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(AMOUNT - platformFee(AMOUNT));
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            expect(await held(project)).to.equal(0);
        });

        it("a veto of an already closed project changes nothing (so a batch of vetoes still lands on the rest)", async function() {
            const project = await signedProject();

            // Close via reimburse
            await project.connect(contractor).reimburse();

            await expect(project.connect(timelock).daoVeto()).to.not.emit(project, "VetoedByDao");
            expect(await project.vetoFeeBps()).to.equal(0n);
            expect(await held(project)).to.equal(AMOUNT);
            expect(await testToken.balanceOf(registry.address)).to.equal(0);
        });

        it("does not let anyone but the timelock veto", async function() {
            const project = await P.createProject(economy, { author, contractor, arbiter, token: testToken });
            await P.fund(project, backer1, AMOUNT);

            await expect(
                project.connect(backer1).daoVeto()
            ).to.be.revertedWith("Only the DAO Timelock can veto a project.");
        });

        it("allows a veto during a dispute, and both sides get their deposits back in full", async function() {
            const project = await disputedProject();

            // The contractor's deposit is pushed back by the veto itself
            expect(await P.gained(project, contractor, () => project.connect(timelock).daoVeto(), false))
                .to.equal(DEPOSIT);

            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.disputeResolution()).to.equal(0);

            // The platform fee is taken from the refunded share only, never from a deposit
            expect(await testToken.balanceOf(registry.address)).to.equal(platformFee(AMOUNT));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(AMOUNT - platformFee(AMOUNT) + DEPOSIT);
            expect(await testToken.balanceOf(arbiter.address)).to.equal(0);
            expect(await held(project)).to.equal(0);
        });
    });

    describe("Contractor's Contest Deposit", function() {

        it("returns the contest deposit in full when no arbitration happens", async function() {
            const project = await disputedProject();
            expect(await project.contractorDeposit()).to.equal(DEPOSIT);

            // The arbiter stays silent past the timeout: anyone closes the dispute
            await time.increaseTo((await project.arbitrationDeadline()) + 1n);
            expect(await P.gained(project, contractor, () => project.connect(backer2).arbitrationPeriodExpired(), false))
                .to.equal(DEPOSIT);

            // No ruling, no fee
            expect(await testToken.balanceOf(arbiter.address)).to.equal(0);
            expect(await testToken.balanceOf(registry.address)).to.equal(0);
        });

        it("returns only the ruling's share of the contest deposit once the arbiter has ruled", async function() {
            const project = await disputedProject();

            await project.connect(arbiter).arbitrate(50, "ruling_hash");
            await time.increaseTo((await project.appealEnds()) + 1n);

            expect(await P.gained(project, contractor, () => project.connect(backer2).finalizeArbitration(), false))
                .to.equal(DEPOSIT * 50n / 100n);

            // The other half paid the arbiter, together with half of the backer's deposit
            expect(await testToken.balanceOf(arbiter.address)).to.equal(DEPOSIT - platformFee(DEPOSIT));
            expect(await project.owed(contractor.address)).to.equal(0);
            await expect(project.connect(contractor).claimOwed()).to.be.revertedWith("Nothing owed");
        });

        it("returns the contest deposit only once", async function() {
            const project = await disputedProject();

            await time.increaseTo((await project.arbitrationDeadline()) + 1n);
            await project.arbitrationPeriodExpired();

            await expect(project.arbitrationPeriodExpired()).to.be.revertedWith("Project must be in dispute stage");
            await expect(project.connect(contractor).claimOwed()).to.be.revertedWith("Nothing owed");
            // Every locked share was disputed, so the contractor has nothing else to take either
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");

            // What the project still holds is the backer's: their share and their own deposit
            expect(await held(project)).to.equal(AMOUNT + DEPOSIT);
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(AMOUNT + DEPOSIT);
            expect(await held(project)).to.equal(0);
        });
    });
});
