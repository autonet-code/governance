const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("./helpers/projects");
const { Stage } = P;

describe("Project Lifecycle under DAO Governance", function () {
    let economy, testToken, mockRepToken;
    let deployer, timelock, registry, governor, author, contractor, arbiter, user1, user2;

    const NATIVE_CURRENCY = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
    const ARBITRATION_FEE_BPS = 500n; // 5% of a disputed share
    const PLATFORM_FEE_BPS = 100n; // 1%
    const AUTHOR_FEE_BPS = 100n; // 1% of what is left after the platform fee

    const platformFeeOn = (x) => x * PLATFORM_FEE_BPS / 10000n;
    const authorFeeOn = (x) => (x - platformFeeOn(x)) * AUTHOR_FEE_BPS / 10000n;
    // What the contractor receives of a payout of x
    const net = (x) => x - platformFeeOn(x) - authorFeeOn(x);

    // Helper function to create a new project
    function createProject(isNative, parties = {}) {
        return P.createProject(economy, {
            name: isNative ? "Native Project" : "ERC20 Project",
            author: parties.author || author,
            contractor: parties.contractor || contractor,
            arbiter: parties.arbiter || arbiter,
            token: isNative ? null : testToken,
        });
    }

    beforeEach(async function () {
        [deployer, timelock, registry, governor, author, contractor, arbiter, user1, user2] = await ethers.getSigners();
        // Instant signing in this fixture; the dispute window is 7 days and the contest window 3
        const f = await P.economyFixture({
            arbitrationFeeBps: Number(ARBITRATION_FEE_BPS),
            platformFeeBps: Number(PLATFORM_FEE_BPS),
            authorFeeBps: Number(AUTHOR_FEE_BPS),
        });
        ({ economy, token: testToken, rep: mockRepToken } = f);

        await testToken.connect(deployer).transfer(author.address, ethers.parseEther("10000"));
        await testToken.connect(deployer).transfer(contractor.address, ethers.parseEther("10000"));
        await testToken.connect(deployer).transfer(user1.address, ethers.parseEther("10000"));
        await testToken.connect(deployer).transfer(user2.address, ethers.parseEther("10000"));
    });

    describe("Happy Path Workflow (ERC20 Project)", function() {
        let project;
        const fundingAmount = ethers.parseEther("1000");

        it("should allow a project to proceed from creation to successful withdrawal", async function() {
            // 1. Create Project (Pending stage)
            project = await createProject(false); // ERC20
            const projectAddr = await project.getAddress();
            expect(await project.stage()).to.equal(Stage.Pending);

            // 2. Fund Project
            await P.fund(project, user1, fundingAmount);
            expect(await project.projectValue()).to.equal(fundingAmount);

            // 3. Contractor signs, putting nothing down (Ongoing stage)
            expect(await P.gained(project, contractor, () => P.sign(project, contractor))).to.equal(0n);
            expect(await project.stage()).to.equal(Stage.Ongoing);
            expect(await testToken.balanceOf(projectAddr)).to.equal(fundingAmount);

            // 4. Contractor declares the work done and nobody disputes: the window's close gives
            //    the contractor every locked share (Closed stage)
            await project.connect(contractor).declareDone();
            expect(await project.stage()).to.equal(Stage.Review);
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            await P.passReview(project);
            await project.connect(user2).closeReview();
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.reviewSettled()).to.be.true;
            expect(await project.availableToContractor()).to.equal(fundingAmount);
            expect(await project.disputeResolution()).to.equal(0); // nothing was disputed, so nothing was ruled on

            // 5. Contractor withdraws payment
            const contractorBalanceBefore = await testToken.balanceOf(contractor.address);
            const authorBalanceBefore = await testToken.balanceOf(author.address);

            await project.connect(contractor).withdrawAsContractor();

            const platformFee = fundingAmount / 100n; // 1%
            const authorFee = (fundingAmount - platformFee) / 100n; // 1% of remainder
            const expectedContractorPayout = fundingAmount - platformFee - authorFee;

            expect(await testToken.balanceOf(contractor.address)).to.equal(contractorBalanceBefore + expectedContractorPayout);
            expect(await testToken.balanceOf(author.address)).to.equal(authorBalanceBefore + authorFee);

            // 6. Verify earnings were recorded in Economy
            const contractorProfile = await economy.getUser(contractor.address);
            const authorProfile = await economy.getUser(author.address);
            const tokenAddr = await testToken.getAddress();

            expect(contractorProfile.earnedTokens[0]).to.equal(tokenAddr);
            expect(contractorProfile.earnedAmounts[0]).to.equal(expectedContractorPayout);
            expect(authorProfile.earnedTokens[0]).to.equal(tokenAddr);
            expect(authorProfile.earnedAmounts[0]).to.equal(authorFee);

            // 7. The contractor staked nothing, so nothing is left to reclaim: the escrow is empty
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            expect(await project.contractorDeposit()).to.equal(0);
            expect(await project.escrowed()).to.equal(0);
            expect(await testToken.balanceOf(projectAddr)).to.equal(0);
        });
    });

    describe("Dispute Path Workflow (Native Project)", function() {
        let project;
        const fundingAmount = ethers.parseEther("10");
        const arbiterPayoutPercent = 60n; // Arbiter rules 60% in favor of contractor

        it("should correctly handle a dispute, arbitration, and partial withdrawals", async function() {
            // 1. Create and fund project; the contractor signs
            project = await createProject(true); // Native
            const projectAddr = await project.getAddress();
            await P.fund(project, user1, fundingAmount);
            await P.sign(project, contractor);
            expect(await project.stage()).to.equal(Stage.Ongoing);

            // 2. The contractor declares the work done, and the backer disputes their share by
            //    depositing the arbiter fee for it
            const deposit = (fundingAmount * ARBITRATION_FEE_BPS) / 10000n;
            await project.connect(contractor).declareDone();
            expect(await P.gained(project, user1, () => project.connect(user1).dispute({ value: deposit }))).to.equal(-deposit);
            expect(await project.stage()).to.equal(Stage.Review);
            expect(await project.totalDisputed()).to.equal(fundingAmount);
            expect(await project.arbitrationFee()).to.equal(deposit);

            // 3. The contractor contests by matching the deposit (Dispute stage)
            await P.passReview(project);
            expect(await P.gained(project, contractor, () => project.connect(contractor).contest({ value: deposit }))).to.equal(-deposit);
            expect(await project.stage()).to.equal(Stage.Dispute);
            expect(await project.contractorDeposit()).to.equal(deposit);
            expect(await ethers.provider.getBalance(projectAddr)).to.equal(fundingAmount + 2n * deposit);

            // 4. Arbiter makes a ruling (Appealable stage)
            const arbiterBalanceBefore = await ethers.provider.getBalance(arbiter.address);
            const arbitrateTx = await project.connect(arbiter).arbitrate(arbiterPayoutPercent, "ruling_hash");
            const arbitrateReceipt = await arbitrateTx.wait();
            const arbitrateGasUsed = arbitrateReceipt.gasUsed * arbitrateTx.gasPrice;

            expect(await project.stage()).to.equal(Stage.Appealable);
            expect(await project.originalDisputeResolution()).to.equal(arbiterPayoutPercent);

            // 5. Simulate appeal period ending without a DAO appeal, then finalize
            await time.increaseTo((await project.appealEnds()) + 1n);
            const treasuryBefore = await ethers.provider.getBalance(registry.address);
            // Finalizing hands the contractor the part of their deposit the ruling doesn't take
            expect(await P.gained(project, contractor, () => project.connect(user1).finalizeArbitration(), false))
                .to.equal((deposit * arbiterPayoutPercent) / 100n);

            // 6. Verify final state (Closed)
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.disputeResolution()).to.equal(arbiterPayoutPercent);
            // Arbiter gets the arbiter fee (the backer's deposit, matched by the contractor's) minus the platform fee
            const arbiterNet = deposit - platformFeeOn(deposit);
            expect(await ethers.provider.getBalance(arbiter.address)).to.equal(arbiterBalanceBefore - arbitrateGasUsed + arbiterNet);
            expect((await ethers.provider.getBalance(registry.address)) - treasuryBefore).to.equal(platformFeeOn(deposit));

            // 7. Contractor withdraws their part of the disputed share
            const expectedContractorShare = (fundingAmount * arbiterPayoutPercent) / 100n;
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(expectedContractorShare));

            // 8. Contributor withdraws the rest of their share and of their deposit
            const userBalanceBefore = await ethers.provider.getBalance(user1.address);

            const withdrawTx = await project.connect(user1).withdrawAsContributor();
            const withdrawReceipt = await withdrawTx.wait();
            const withdrawGas = withdrawReceipt.gasUsed * withdrawTx.gasPrice;

            const expectedUserRefund = (fundingAmount * (100n - arbiterPayoutPercent)) / 100n
                + (deposit * (100n - arbiterPayoutPercent)) / 100n;

            expect(await ethers.provider.getBalance(user1.address)).to.equal(userBalanceBefore + expectedUserRefund - withdrawGas);
            expect(await ethers.provider.getBalance(projectAddr)).to.equal(0);

            // 9. Verify spendings were recorded in Economy: the contribution and the deposit, less what came back
            const userProfile = await economy.getUser(user1.address);
            const expectedExpenditure = fundingAmount + deposit - expectedUserRefund;
            expect(userProfile.spentTokens[0]).to.equal(NATIVE_CURRENCY);
            expect(userProfile.spentAmounts[0]).to.equal(expectedExpenditure);
        });
    });

    describe("Alternative & Edge Cases", function() {
        it("should allow a contributor to withdraw funds before a contract is signed", async function() {
            const project = await createProject(false); // ERC20
            const fundingAmount = ethers.parseEther("250");
            await testToken.connect(user1).approve(await project.getAddress(), fundingAmount);
            await project.connect(user1).sendFunds(fundingAmount);

            const userBalanceBefore = await testToken.balanceOf(user1.address);
            await project.connect(user1).withdrawAsContributor();
            expect(await testToken.balanceOf(user1.address)).to.equal(userBalanceBefore + fundingAmount);
        });

        it("a backer's dispute can't be repeated, and decides their own share only", async function() {
            const project = await createProject(false); // ERC20
            const amount1 = ethers.parseEther("300"); // 30%
            const amount2 = ethers.parseEther("700"); // 70%
            await P.fund(project, user1, amount1);
            await P.fund(project, user2, amount2);
            await P.sign(project, contractor);
            await project.connect(contractor).declareDone();

            // 1. Minority user (user1) disputes. Only their share is disputed, whatever the majority does.
            const deposit = (amount1 * ARBITRATION_FEE_BPS) / 10000n;
            expect(await P.gained(project, user1, () => P.dispute(project, user1))).to.equal(-deposit);
            expect(await project.stage()).to.equal(Stage.Review);
            expect(await project.totalDisputed()).to.equal(amount1);
            expect(await project.arbitrationFee()).to.equal(deposit);
            expect(await project.depositOf(user1.address)).to.equal(deposit);

            // 2. There is no second vote to cast: the dispute stands as it is.
            await expect(P.dispute(project, user1)).to.be.revertedWith("Share already disputed");
            expect(await project.totalDisputed()).to.equal(amount1);
            expect(await project.arbitrationFee()).to.equal(deposit);

            // 3. Majority user (user2) stays silent: the window's close gives the contractor their
            //    share and no more, and the disputed share keeps the project open.
            await P.passReview(project);
            await project.connect(user2).closeReview();
            expect(await project.stage()).to.equal(Stage.Review);
            expect(await project.availableToContractor()).to.equal(amount2);
            await expect(P.dispute(project, user2)).to.be.revertedWith("Shares can only be disputed during the dispute window");
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(amount2));

            // 4. The contractor lets the time to contest pass: user1 takes share and deposit back.
            await time.increaseTo((await project.contestDeadline()) + 1n);
            await project.connect(user2).closeReview();
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await P.gained(project, user1, () => project.connect(user1).withdrawAsContributor())).to.equal(amount1 + deposit);
            expect(await P.gained(project, user2, () => project.connect(user2).withdrawAsContributor())).to.equal(0n);
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("should enforce the projectThreshold for creating projects", async function() {
            const threshold = ethers.parseEther("10");
            await economy.connect(timelock).setProjectThreshold(threshold);

            // This should fail, author has no RepTokens
            await expect(createProject(true)).to.be.revertedWith("Insufficient reputation to create a project");

            // Mint some mock rep tokens to the author
            await mockRepToken.connect(deployer).mint(author.address, threshold);

            // This should now succeed
            await expect(createProject(true)).to.not.be.reverted;
        });
    });
});
// project-lifecycle.test.js
