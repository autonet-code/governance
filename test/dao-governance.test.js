const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("./helpers/projects");
const { Stage, DAY } = P;

describe("DAO-Governed Economy", function () {
    let economy, testToken, mockRepToken;
    let deployer, timelock, registry, governor, author, contractor, arbiter, user1;

    // Constants
    const NATIVE_CURRENCY = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
    const ARBITRATION_FEE_BPS = 500; // 5%
    const PLATFORM_FEE_BPS = 100n; // 1%
    const AUTHOR_FEE_BPS = 100n; // 1% of what is left after the platform fee
    const DISPUTE_WINDOW = 7 * DAY;
    const CONTEST_WINDOW = 3 * DAY;

    beforeEach(async function () {
        [deployer, timelock, registry, governor, author, contractor, arbiter, user1] = await ethers.getSigners();

        // An Economy with its implementations, a test ERC20 and a mock rep token, handed to the DAO
        // the way the factory does it. Signing is instant in this fixture.
        const f = await P.economyFixture({
            arbitrationFeeBps: ARBITRATION_FEE_BPS,
            platformFeeBps: Number(PLATFORM_FEE_BPS),
            authorFeeBps: Number(AUTHOR_FEE_BPS),
            disputeWindow: DISPUTE_WINDOW,
            contestWindow: CONTEST_WINDOW,
        });
        ({ economy, token: testToken, rep: mockRepToken } = f);

        // Distribute test tokens
        await testToken.connect(deployer).transfer(author.address, ethers.parseEther("10000"));
        await testToken.connect(deployer).transfer(contractor.address, ethers.parseEther("10000"));
        await testToken.connect(deployer).transfer(user1.address, ethers.parseEther("10000"));
    });

    describe("Deployment & Setup", function () {
        it("should correctly set the DAO addresses", async function () {
            expect(await economy.timelockAddress()).to.equal(timelock.address);
            expect(await economy.registryAddress()).to.equal(registry.address);
            expect(await economy.governorAddress()).to.equal(governor.address);
            expect(await economy.repTokenAddress()).to.equal(await mockRepToken.getAddress());
        });

        it("should prevent setting DAO addresses more than once", async function () {
            await expect(
                economy.connect(deployer).setDaoAddresses(timelock.address, registry.address, governor.address, await mockRepToken.getAddress())
            ).to.be.revertedWith("DAO addresses can only be set once.");
        });
    });

    describe("DAO Parameter Governance", function () {
        it("should allow the DAO Timelock to set parameters", async function () {
            const newPlatformFee = 250; // 2.5%
            await expect(economy.connect(timelock).setPlatformFee(newPlatformFee))
                .to.emit(economy, "PlatformFeeSet").withArgs(newPlatformFee);
            expect(await economy.platformFeeBps()).to.equal(newPlatformFee);

            const newDisputeWindow = 2 * DAY;
            await expect(economy.connect(timelock).setDisputeWindow(newDisputeWindow))
                .to.emit(economy, "DisputeWindowSet").withArgs(newDisputeWindow);
            expect(await economy.disputeWindow()).to.equal(newDisputeWindow);

            const newContestWindow = DAY;
            await expect(economy.connect(timelock).setContestWindow(newContestWindow))
                .to.emit(economy, "ContestWindowSet").withArgs(newContestWindow);
            expect(await economy.contestWindow()).to.equal(newContestWindow);

            const config = await economy.getConfig();
            expect(config.platformFeeBps).to.equal(newPlatformFee);
            expect(config.disputeWindow).to.equal(newDisputeWindow);
            expect(config.contestWindow).to.equal(newContestWindow);
        });

        it("only the DAO Timelock sets the dispute window and the contest window, above zero and at most 365 days", async function () {
            const windows = [
                ["setDisputeWindow", "disputeWindow", "DisputeWindowSet", DISPUTE_WINDOW],
                ["setContestWindow", "contestWindow", "ContestWindowSet", CONTEST_WINDOW],
            ];
            for (const [set, get, event, initial] of windows) {
                // The deployer configured the windows before the DAO took over, and can't any more
                for (const who of [author, deployer, governor]) {
                    await expect(economy.connect(who)[set](DAY)).to.be.revertedWith("Protected");
                }
                await expect(economy.connect(timelock)[set](0)).to.be.revertedWith("Period out of range");
                await expect(economy.connect(timelock)[set](365 * DAY + 1)).to.be.revertedWith("Period out of range");
                expect(await economy[get]()).to.equal(initial); // a refused value changes nothing

                await expect(economy.connect(timelock)[set](1)).to.emit(economy, event).withArgs(1);
                expect(await economy[get]()).to.equal(1);
                await expect(economy.connect(timelock)[set](365 * DAY)).to.emit(economy, event).withArgs(365 * DAY);
                expect(await economy[get]()).to.equal(365 * DAY);
            }
        });

        it("should prevent non-Timelock addresses from setting parameters", async function () {
            await expect(economy.connect(author).setPlatformFee(200))
                .to.be.revertedWith("Protected");

            await expect(economy.connect(deployer).setArbitrationFee(1000))
                .to.be.revertedWith("Protected");
        });
    });

    describe("Project Creation & DAO Awareness", function() {
        it("a new NativeProject clone takes the DAO addresses from the Economy", async function() {
            // Author creates project with initial funding
            const project = await P.createProject(economy, {
                name: "Native Test", author, contractor, arbiter, value: ethers.parseEther("1") });

            expect(await project.daoTimelock()).to.equal(timelock.address);
            expect(await project.daoGovernor()).to.equal(governor.address);
        });

        it("a project runs on the DAO-governed dispute window and contest window", async function() {
            // 1. DAO sets custom windows
            const disputeWindow = 2n * BigInt(DAY);
            const contestWindow = BigInt(DAY);
            await economy.connect(timelock).setDisputeWindow(disputeWindow);
            await economy.connect(timelock).setContestWindow(contestWindow);

            // 2. Create project (author can optionally fund): naming the parties fixes the windows for it
            const project = await P.createProject(economy, { name: "Window Test", author, contractor, arbiter });
            const terms = await project.terms();
            expect(terms.disputeWindow).to.equal(disputeWindow);
            expect(terms.contestWindow).to.equal(contestWindow);

            // 3. Fund project
            const fundingAmount = ethers.parseEther("10");
            await P.fund(project, user1, fundingAmount);

            // 4. Contractor signs and declares the work done: backers get the DAO's window to dispute
            await P.sign(project, contractor);
            await project.connect(contractor).declareDone();
            const reviewEnds = BigInt(await time.latest()) + disputeWindow;
            expect(await project.reviewEnds()).to.equal(reviewEnds);
            expect(await project.contestDeadline()).to.equal(reviewEnds + contestWindow);

            // 5. Nobody disputes. The project can't close at the window's last moment, and can right after it.
            await time.increaseTo(reviewEnds - 1n); // the next transaction lands on reviewEnds itself
            await expect(project.closeReview()).to.be.revertedWith("The dispute window is still open");
            await P.after(reviewEnds);
            await project.closeReview();

            // 6. Verify stage changed to Closed, with the whole contribution the contractor's
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.availableToContractor()).to.equal(fundingAmount);
        });
    });

    describe("DAO Veto Functionality", function() {
        it("should allow the DAO Timelock to veto an ongoing project", async function() {
            // 1. Create project
            const project = await P.createProject(economy, {
                name: "Veto Test", author, contractor, arbiter, token: testToken });
            const projectAddress = await project.getAddress();

            // 2. Fund project
            const fundingAmount = ethers.parseEther("500");
            await testToken.connect(user1).approve(projectAddress, fundingAmount);
            await project.connect(user1).sendFunds(fundingAmount);

            // 3. Contractor signs
            await P.sign(project, contractor);
            expect(await project.stage()).to.equal(Stage.Ongoing);

            // 4. Veto the project: the platform fee on the refund goes to the treasury
            const fee = fundingAmount * PLATFORM_FEE_BPS / 10000n;
            const treasuryBefore = await testToken.balanceOf(registry.address);
            await expect(project.connect(timelock).daoVeto())
                .to.emit(project, "VetoedByDao").withArgs(timelock.address);
            expect((await testToken.balanceOf(registry.address)) - treasuryBefore).to.equal(fee);

            // 5. Verify state
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.disputeResolution()).to.equal(0);

            // 6. Verify user gets a full refund, less the platform fee
            const userBalanceBefore = await testToken.balanceOf(user1.address);
            await project.connect(user1).withdrawAsContributor();
            const userBalanceAfter = await testToken.balanceOf(user1.address);
            expect(userBalanceAfter).to.equal(userBalanceBefore + fundingAmount - fee);

            // 7. The contractor is paid nothing, and nothing stays in the project
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            expect(await testToken.balanceOf(projectAddress)).to.equal(0);
        });

        it("should prevent non-Timelock addresses from vetoing", async function() {
            const project = await P.createProject(economy, { name: "No Veto Test", author, contractor, arbiter });

            await expect(project.connect(author).daoVeto())
                .to.be.revertedWith("Only the DAO Timelock can veto a project.");
        });
    });

    describe("Token-Aware Accounting & getUser", function() {
        it("should correctly record native and ERC20 earnings and be retrievable via getUser", async function() {
            // --- Phase 1: Native Project ---
            const nativeFunding = ethers.parseEther("10");
            const nativeProject = await P.createProject(economy, { name: "Native Accounting", author, contractor, arbiter });
            const nativeProjectAddr = await nativeProject.getAddress();

            await nativeProject.connect(user1).sendFunds({ value: nativeFunding });

            // The contractor signs and declares the work done; nobody disputes, so the window's close
            // makes the whole contribution theirs
            await P.sign(nativeProject, contractor);
            await P.release(nativeProject, contractor);
            expect(await nativeProject.stage()).to.equal(Stage.Closed);
            await nativeProject.connect(contractor).withdrawAsContractor();

            // --- Phase 2: ERC20 Project ---
            const tokenFunding = ethers.parseEther("1000");
            const tokenAddr = await testToken.getAddress();
            const erc20Project = await P.createProject(economy, {
                name: "ERC20 Accounting", author, contractor, arbiter, token: testToken });
            const erc20ProjectAddr = await erc20Project.getAddress();

            await testToken.connect(user1).approve(erc20ProjectAddr, tokenFunding);
            await erc20Project.connect(user1).sendFunds(tokenFunding);

            await P.sign(erc20Project, contractor);
            await P.release(erc20Project, contractor);
            expect(await erc20Project.stage()).to.equal(Stage.Closed);
            await erc20Project.connect(contractor).withdrawAsContractor();

            // --- Phase 3: Verification ---
            const contractorProfile = await economy.getUser(contractor.address);

            const nativePlatformFee = (nativeFunding * PLATFORM_FEE_BPS) / 10000n;
            const nativeAuthorFee = ((nativeFunding - nativePlatformFee) * AUTHOR_FEE_BPS) / 10000n;
            const expectedNativeEarning = nativeFunding - nativePlatformFee - nativeAuthorFee;

            const tokenPlatformFee = (tokenFunding * PLATFORM_FEE_BPS) / 10000n;
            const tokenAuthorFee = ((tokenFunding - tokenPlatformFee) * AUTHOR_FEE_BPS) / 10000n;
            const expectedTokenEarning = tokenFunding - tokenPlatformFee - tokenAuthorFee;

            expect(contractorProfile.earnedTokens).to.have.lengthOf(2);
            expect(contractorProfile.earnedAmounts).to.have.lengthOf(2);
            expect(contractorProfile.earnedTokens).to.include(NATIVE_CURRENCY);
            expect(contractorProfile.earnedTokens).to.include(tokenAddr);

            const nativeIndex = contractorProfile.earnedTokens.indexOf(NATIVE_CURRENCY);
            const tokenIndex = contractorProfile.earnedTokens.indexOf(tokenAddr);

            expect(contractorProfile.earnedAmounts[nativeIndex]).to.equal(expectedNativeEarning);
            expect(contractorProfile.earnedAmounts[tokenIndex]).to.equal(expectedTokenEarning);

            expect(contractorProfile.projectsAsContractor).to.have.lengthOf(2);
            expect(contractorProfile.projectsAsContractor).to.include(nativeProjectAddr);
            expect(contractorProfile.projectsAsContractor).to.include(erc20ProjectAddr);
        });
    });
});
// dao-governance.test.js
