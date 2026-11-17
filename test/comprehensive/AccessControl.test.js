const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { passCoolingOff } = require("../helpers/coolingOff");
const P = require("../helpers/projects");
const { Stage, DAY, DURATION } = P;

/**
 * Comprehensive Access Control Tests
 *
 * Tests all permission scenarios:
 * - Function access restrictions
 * - Stage restrictions
 * - Role-based access
 */
describe("Comprehensive Access Control Tests", function () {
    let economy, testToken, timelock, author, contractor, arbiter, backer1, backer2, randomUser;

    const ARBITRATION_FEE_BPS = 100n;
    const PLATFORM_FEE_BPS = 250n;
    const AUTHOR_FEE_BPS = 500n;
    const PROJECT_THRESHOLD = ethers.parseEther("1000");
    const AMOUNT = ethers.parseEther("1000");

    // What a backer puts down to dispute a locked share of x
    const deposit = (x) => (x * ARBITRATION_FEE_BPS) / 10000n;
    // What the contractor receives of a payout of x: the platform fee comes off first, the author fee off the rest
    const net = (x) => {
        const afterPlatform = x - (x * PLATFORM_FEE_BPS) / 10000n;
        return afterPlatform - (afterPlatform * AUTHOR_FEE_BPS) / 10000n;
    };

    const createERC20Project = () =>
        P.createProject(economy, { author, contractor, arbiter, token: testToken, name: "Test Project" });
    const createOpenProject = () => P.createProject(economy, { author, token: testToken, name: "Test Project" });

    // Funded by backer1 with 1000, all of it locked, and signed
    async function signedProject() {
        const project = await createERC20Project();
        await P.fund(project, backer1, AMOUNT);
        await P.sign(project, contractor);
        return project;
    }

    // In arbitration: backer1 disputed the whole 1000 and the contractor contested
    async function disputedProject() {
        const project = await signedProject();
        await P.toDispute(project, contractor, [backer1]);
        return project;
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
        [, , , , author, contractor, arbiter, backer1, backer2, randomUser] = await ethers.getSigners();

        await economy.connect(timelock).setProjectThreshold(PROJECT_THRESHOLD);
        await rep.mint(author.address, PROJECT_THRESHOLD);

        for (const s of [backer1, backer2, contractor]) {
            await testToken.transfer(s.address, ethers.parseEther("100000"));
        }
    });

    describe("setParties Access Control", function () {

        it("only the author can name the parties", async function () {
            const project = await createOpenProject();

            await expect(
                project.connect(randomUser).setParties(contractor.address, arbiter.address, "terms", DURATION)
            ).to.be.revertedWith("Only the Project's Author can set the other parties.");

            await project.connect(author).setParties(contractor.address, arbiter.address, "terms", DURATION);
            expect(await project.contractor()).to.equal(contractor.address);
            expect(await project.arbiter()).to.equal(arbiter.address);
            expect((await project.terms()).duration).to.equal(BigInt(DURATION));
        });

        it("the parties can only be named while the project is open", async function () {
            const project = await createERC20Project(); // parties named at creation: already pending

            await expect(
                project.connect(author).setParties(contractor.address, arbiter.address, "terms", DURATION)
            ).to.be.revertedWith("Parties can only be set in 'open' stage.");
        });
    });

    describe("signContract Access Control", function () {

        it("only the contractor can sign, and signing costs them nothing", async function () {
            const project = await createERC20Project();
            await P.fund(project, backer1, AMOUNT);
            await passCoolingOff(project);

            await expect(
                project.connect(randomUser).signContract()
            ).to.be.revertedWith("Only the designated contractor can sign the contract");

            // No stake is taken at signing: the contractor has approved nothing and pays nothing
            expect(await P.gained(project, contractor, () => project.connect(contractor).signContract())).to.equal(0n);
            expect(await project.stage()).to.equal(Stage.Ongoing);
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(AMOUNT);
        });

        it("a project can only be signed while it is pending", async function () {
            const project = await signedProject();

            await expect(
                project.connect(contractor).signContract()
            ).to.be.revertedWith("The project can only be signed while in `pending` stage.");
        });

        it("signing waits for the cooling-off that starts when the parties are named", async function () {
            const project = await createOpenProject();
            await P.fund(project, backer1, AMOUNT);

            await project.connect(author).setParties(contractor.address, arbiter.address, "terms", DURATION);
            const coolingOffEnds = BigInt(await time.latest()) + BigInt(DAY);
            expect(await project.coolingOffPeriodEnds()).to.equal(coolingOffEnds);

            const blocked = "Contract signing is blocked during the cooling-off period.";
            await expect(project.connect(contractor).signContract()).to.be.revertedWith(blocked);

            // The last moment of the cooling-off still belongs to the backers
            await time.setNextBlockTimestamp(coolingOffEnds);
            await expect(project.connect(contractor).signContract()).to.be.revertedWith(blocked);

            await P.after(coolingOffEnds);
            await project.connect(contractor).signContract();
            expect(await project.stage()).to.equal(Stage.Ongoing);
        });
    });

    describe("dispute Access Control", function () {

        it("only a backer with locked funds can dispute", async function () {
            const project = await signedProject();
            await project.connect(contractor).declareDone();

            const refused = "Only backers with locked funds can dispute";
            await expect(project.connect(randomUser).dispute()).to.be.revertedWith(refused);
            await expect(project.connect(contractor).dispute()).to.be.revertedWith(refused);
            await expect(project.connect(arbiter).dispute()).to.be.revertedWith(refused);

            await P.dispute(project, backer1);
            expect(await project.disputing(backer1.address)).to.equal(true);
            expect(await project.depositOf(backer1.address)).to.equal(deposit(AMOUNT));
            expect(await project.totalDisputed()).to.equal(AMOUNT);
        });

        it("a share can only be disputed during the dispute window", async function () {
            const project = await createERC20Project();
            await P.fund(project, backer1, AMOUNT);
            const refused = "Shares can only be disputed during the dispute window";

            await expect(project.connect(backer1).dispute()).to.be.revertedWith(refused); // pending

            await P.sign(project, contractor);
            await expect(project.connect(backer1).dispute()).to.be.revertedWith(refused); // ongoing: nothing declared yet

            await project.connect(contractor).declareDone();
            await P.passReview(project);
            await expect(project.connect(backer1).dispute()).to.be.revertedWith(refused); // the window has closed
            expect(await project.totalDisputed()).to.equal(0n);
        });
    });

    describe("contest Access Control", function () {

        it("only the contractor can contest the disputes", async function () {
            const project = await signedProject();
            await project.connect(contractor).declareDone();
            await P.dispute(project, backer1);
            await P.passReview(project);

            await expect(project.connect(randomUser).contest()).to.be.revertedWith("Only the contractor can contest");
            await expect(project.connect(backer1).contest()).to.be.revertedWith("Only the contractor can contest");

            await P.contest(project, contractor);
            expect(await project.stage()).to.equal(Stage.Dispute);
            // The contractor matches what the disputing backers put down
            expect(await project.contractorDeposit()).to.equal(deposit(AMOUNT));
        });

        it("the contractor can only contest once the dispute window has closed", async function () {
            const project = await createERC20Project();
            await P.fund(project, backer1, AMOUNT);
            const refused = "The dispute window is still open";

            await expect(project.connect(contractor).contest()).to.be.revertedWith(refused); // pending

            await P.sign(project, contractor);
            await expect(project.connect(contractor).contest()).to.be.revertedWith(refused); // ongoing

            await project.connect(contractor).declareDone();
            await P.dispute(project, backer1);
            await expect(P.contest(project, contractor)).to.be.revertedWith(refused); // backers can still dispute
            expect(await project.stage()).to.equal(Stage.Review);
        });
    });

    describe("reimburse Access Control", function () {

        it("only the contractor can give the work up", async function () {
            const project = await signedProject();

            await expect(
                project.connect(randomUser).reimburse()
            ).to.be.revertedWith("Only the contractor can call this function.");

            await project.connect(contractor).reimburse();
            expect(await project.stage()).to.equal(Stage.Closed);
        });
    });

    describe("arbitrate Access Control", function () {

        it("only the arbiter can rule", async function () {
            const project = await disputedProject();

            await expect(
                project.connect(randomUser).arbitrate(50, "ruling")
            ).to.be.revertedWith("Only the Arbiter can call this function");
            await expect(
                project.connect(contractor).arbitrate(100, "ruling")
            ).to.be.revertedWith("Only the Arbiter can call this function");

            await project.connect(arbiter).arbitrate(50, "ruling");
            expect(await project.stage()).to.equal(Stage.Appealable);
            expect(await project.originalDisputeResolution()).to.equal(50n);
        });

        it("the arbiter can only rule on a project in dispute", async function () {
            const project = await signedProject();
            const refused = "Arbitration can only occur if the project is in dispute.";

            await expect(project.connect(arbiter).arbitrate(50, "ruling")).to.be.revertedWith(refused); // ongoing

            // A disputed share is not in arbitration until the contractor contests
            await project.connect(contractor).declareDone();
            await P.dispute(project, backer1);
            await expect(project.connect(arbiter).arbitrate(50, "ruling")).to.be.revertedWith(refused);
            await P.passReview(project);
            await expect(project.connect(arbiter).arbitrate(50, "ruling")).to.be.revertedWith(refused);
        });

        it("a ruling above 100 percent is refused", async function () {
            const project = await disputedProject();

            await expect(
                project.connect(arbiter).arbitrate(101, "ruling")
            ).to.be.revertedWith("Resolution needs to be a number between 0 and 100");
            expect(await project.stage()).to.equal(Stage.Dispute);
        });
    });

    describe("withdrawAsContractor Access Control", function () {

        it("only the contractor can withdraw as contractor", async function () {
            const project = await disputedProject();
            await project.connect(arbiter).arbitrate(50, "ruling");
            await time.increaseTo((await project.appealEnds()) + 1n);
            await project.finalizeArbitration();

            await expect(
                project.connect(randomUser).withdrawAsContractor()
            ).to.be.revertedWith("Only the contractor can withdraw.");
            await expect(
                project.connect(backer1).withdrawAsContractor()
            ).to.be.revertedWith("Only the contractor can withdraw.");

            // Half of the disputed 1000 is the contractor's, less the fees
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net((AMOUNT * 50n) / 100n));
        });

        it("the contractor has nothing to withdraw until the dispute window has closed", async function () {
            const project = await signedProject();

            await expect(
                project.connect(contractor).withdrawAsContractor()
            ).to.be.revertedWith("Nothing to withdraw"); // ongoing

            await project.connect(contractor).declareDone();
            const reviewEnds = await project.reviewEnds();
            await time.setNextBlockTimestamp(reviewEnds); // the window's last moment is still the backers'
            await expect(
                project.connect(contractor).withdrawAsContractor()
            ).to.be.revertedWith("Nothing to withdraw");
            expect(await project.stage()).to.equal(Stage.Review);

            // Nobody disputed: the whole 1000 is the contractor's from the next moment on
            await P.after(reviewEnds);
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(AMOUNT));
            expect(await project.stage()).to.equal(Stage.Closed);
        });
    });

    describe("Stage Transitions", function () {

        it("a project the contractor gives up goes Open, Pending, Ongoing, Closed", async function () {
            const project = await createOpenProject();
            expect(await project.stage()).to.equal(Stage.Open);

            await project.connect(author).setParties(contractor.address, arbiter.address, "terms", DURATION);
            expect(await project.stage()).to.equal(Stage.Pending);

            await P.fund(project, backer1, AMOUNT);
            await P.sign(project, contractor);
            expect(await project.stage()).to.equal(Stage.Ongoing);

            await project.connect(contractor).reimburse();
            expect(await project.stage()).to.equal(Stage.Closed);
        });

        it("a contested project goes Ongoing, Review, Dispute, Appealable, Closed", async function () {
            const project = await signedProject();
            expect(await project.stage()).to.equal(2n); // Ongoing

            await project.connect(contractor).declareDone();
            expect(await project.stage()).to.equal(3n); // Review

            // A dispute alone moves nothing: the project waits in Review for the contractor to contest
            await P.dispute(project, backer1);
            await P.passReview(project);
            expect(await project.stage()).to.equal(3n);

            await P.contest(project, contractor);
            expect(await project.stage()).to.equal(4n); // Dispute

            await project.connect(arbiter).arbitrate(50, "ruling");
            expect(await project.stage()).to.equal(5n); // Appealable

            await time.increaseTo((await project.appealEnds()) + 1n);
            await project.finalizeArbitration();
            expect(await project.stage()).to.equal(6n); // Closed
        });
    });

    describe("Contribution Stage Restrictions", function () {

        it("an open project takes contributions", async function () {
            const project = await createOpenProject();

            await testToken.connect(backer1).approve(await project.getAddress(), AMOUNT);
            await project.connect(backer1).sendFunds(AMOUNT);

            expect(await project.projectValue()).to.equal(AMOUNT);
        });

        it("a pending project takes contributions", async function () {
            const project = await createERC20Project();

            await testToken.connect(backer1).approve(await project.getAddress(), AMOUNT);
            await project.connect(backer1).sendFunds(AMOUNT);

            expect(await project.projectValue()).to.equal(AMOUNT);
        });

        it("a signed project takes no more contributions", async function () {
            const project = await signedProject();

            await testToken.connect(backer2).approve(await project.getAddress(), AMOUNT);
            await expect(
                project.connect(backer2).sendFunds(AMOUNT)
            ).to.be.revertedWith("Funding is only allowed when the project is in 'open' or 'pending' stage.");
            expect(await project.projectValue()).to.equal(AMOUNT);
        });
    });
});
