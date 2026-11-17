const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployClone } = require("./helpers/clones");
const P = require("./helpers/projects");
const { Stage, DAY } = P;

describe("Appeals and Advanced Fund Handling", function () {
    let economy, nativeProjectImpl, erc20ProjectImpl, testToken, mockRepToken, mockGovernor;
    let deployer, timelock, registry, author, contractor, arbiter, user1, daoMember;

    const ARBITRATION_FEE_BPS = 500n; // 5%
    const PLATFORM_FEE_BPS = 100n; // the Economy's default
    const AUTHOR_FEE_BPS = 100n; // the Economy's default
    const APPEAL_PERIOD = 7n * BigInt(DAY); // the Economy's default
    const PROJECT_THRESHOLD = ethers.parseEther("1000");

    const platformFee = (x) => x * PLATFORM_FEE_BPS / 10000n;
    // What the contractor receives of a payout of x: the platform fee first, the author fee on the rest
    const net = (x) => {
        const remainder = x - platformFee(x);
        return remainder - remainder * AUTHOR_FEE_BPS / 10000n;
    };

    // Helper to set up a project in the Dispute stage
    async function setupDisputedProject() {
        const project = await P.createProject(economy, { author, contractor, arbiter, token: testToken, name: "Appeal Test" });

        // Fund the project and sign
        const fundingAmount = ethers.parseEther("5000");
        await P.fund(project, user1, fundingAmount);
        await P.sign(project, contractor);

        // The only backer disputes the whole of it, and the contractor matches the deposit to contest
        await P.toDispute(project, contractor, [user1]);
        expect(await project.stage()).to.equal(Stage.Dispute);

        const arbitrationFee = (fundingAmount * ARBITRATION_FEE_BPS) / 10000n;
        expect(await project.arbitrationFee()).to.equal(arbitrationFee);
        expect(await project.contractorDeposit()).to.equal(arbitrationFee);

        return { project, fundingAmount, arbitrationFee };
    }

    beforeEach(async function () {
        [deployer, timelock, registry, author, contractor, arbiter, user1, daoMember] = await ethers.getSigners();

        // Deploy implementations and core contracts
        const NativeProjectImpl = await ethers.getContractFactory("NativeProject");
        nativeProjectImpl = await NativeProjectImpl.deploy();
        const ERC20ProjectImpl = await ethers.getContractFactory("ERC20Project");
        erc20ProjectImpl = await ERC20ProjectImpl.deploy();
        economy = await deployClone("Economy", ARBITRATION_FEE_BPS);

        // Deploy mocks
        const TestToken = await ethers.getContractFactory("TestToken");
        testToken = await TestToken.deploy();
        const MockRepToken = await ethers.getContractFactory("MockRepToken");
        mockRepToken = await MockRepToken.deploy();
        const MockGovernor = await ethers.getContractFactory("MockGovernor");
        mockGovernor = await MockGovernor.deploy();

        // Link contracts
        await economy.connect(deployer).setImplementations(await nativeProjectImpl.getAddress(), await erc20ProjectImpl.getAddress());
        await economy.setMinCoolingOffPeriod(0); // instant signing in this fixture
        await economy.setCoolingOffPeriod(0);
        await economy.connect(deployer).setDaoAddresses(timelock.address, registry.address, await mockGovernor.getAddress(), await mockRepToken.getAddress());

        // Set DAO parameters
        await economy.connect(timelock).setProjectThreshold(PROJECT_THRESHOLD);

        // Mint reputation to the author so they can create projects
        await mockRepToken.mint(author.address, PROJECT_THRESHOLD);

        // Distribute tokens
        await testToken.connect(deployer).transfer(author.address, ethers.parseEther("10000"));
        await testToken.connect(deployer).transfer(contractor.address, ethers.parseEther("10000"));
        await testToken.connect(deployer).transfer(user1.address, ethers.parseEther("10000"));
    });

    describe("Full Appeal Lifecycle", function() {
        let project, fundingAmount, arbitrationFee;

        beforeEach(async function() {
            const result = await setupDisputedProject();
            project = result.project;
            fundingAmount = result.fundingAmount;
            arbitrationFee = result.arbitrationFee;
        });

        it("lets the DAO overrule an open ruling directly, with no on-chain appeal step", async function() {
            // 1. Arbiter rules, moving to Appealable
            await project.connect(arbiter).arbitrate(60, "arbiter_ruling");
            expect(await project.stage()).to.equal(Stage.Appealable);

            // 2. The DAO's overrule proposal executes and calls the project
            const daoRuling = 25n; // DAO is less generous
            // The contractor gets back what the DAO's ruling, not the arbiter's, leaves of the deposit
            expect(await P.gained(project, contractor, () => project.connect(timelock).daoOverrule(daoRuling, "dao_ruling"), false))
                .to.equal(arbitrationFee * daoRuling / 100n);
            expect(await project.stage()).to.equal(Stage.Closed);

            // 3. Verify final state
            expect(await project.disputeResolution()).to.equal(daoRuling);
            expect(await project.ruling_hash()).to.equal("dao_ruling");

            // 4. Verify arbiter was still paid because they ruled
            const arbiterNet = arbitrationFee - platformFee(arbitrationFee);
            expect(await testToken.balanceOf(arbiter.address)).to.equal(arbiterNet);

            // 5. The disputed share and the backer's deposit follow the DAO's ruling too
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(fundingAmount * daoRuling / 100n));
            expect(await P.gained(project, user1, () => project.connect(user1).withdrawAsContributor()))
                .to.equal(fundingAmount * (100n - daoRuling) / 100n + arbitrationFee * (100n - daoRuling) / 100n);
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("finalizes the arbiter's ruling once the appeal window closes, and blocks a late overrule", async function() {
            await project.connect(arbiter).arbitrate(70, "original_ruling");
            expect(await project.stage()).to.equal(Stage.Appealable);
            expect(await project.appealEnds()).to.equal(BigInt(await time.latest()) + APPEAL_PERIOD);

            await expect(project.connect(user1).finalizeArbitration())
                .to.be.revertedWith("Appeal/Finalization period has not ended yet");
            await time.increaseTo((await project.appealEnds()) + 1n);

            await expect(project.connect(timelock).daoOverrule(10, "too_late"))
                .to.be.revertedWith("DAO can only overrule an open ruling or a silent arbiter");

            // Anyone can now finalize
            await project.connect(user1).finalizeArbitration();
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.disputeResolution()).to.equal(70);
            expect(await project.ruling_hash()).to.equal("original_ruling");
        });
    });

    // Test suite for the inactive arbiter scenario
    describe("Arbiter Inactivity & Escalation", function() {
        let project, fundingAmount, arbitrationFee;

        beforeEach(async function() {
            const result = await setupDisputedProject();
            project = result.project;
            fundingAmount = result.fundingAmount;
            arbitrationFee = result.arbitrationFee;
        });

        it("lets the DAO overrule a silent arbiter after the appeal period", async function() {
            // 1. Verify we are in the Dispute stage
            expect(await project.stage()).to.equal(Stage.Dispute);

            // 2. Fast-forward time past the arbiter's exclusive ruling window
            await time.increase(APPEAL_PERIOD + 1n);

            // 3. DAO overrules and closes the project. The contractor's contest deposit is divided by
            //    the DAO's ruling like any other: 10% of it comes back, the rest pays the fee
            expect(await P.gained(project, contractor, () => project.connect(timelock).daoOverrule(10, "dao_intervention"), false))
                .to.equal(arbitrationFee * 10n / 100n);
            expect(await project.stage()).to.equal(Stage.Closed);

            // 4. Verify the consequences of arbiter inactivity
            // Arbiter should NOT be paid
            expect(await testToken.balanceOf(arbiter.address)).to.equal(0);

            // The forfeited fee should be in the DAO treasury (Registry), whole
            expect(await testToken.balanceOf(registry.address)).to.equal(arbitrationFee);

            // The backer won 90%: that much of the share and of the deposit comes back
            expect(await P.gained(project, user1, () => project.connect(user1).withdrawAsContributor()))
                .to.equal(fundingAmount * 90n / 100n + arbitrationFee * 90n / 100n);

            // Nothing more of the deposit is left for the contractor to claim
            await expect(project.connect(contractor).claimOwed()).to.be.revertedWith("Nothing owed");
        });

        it("keeps the DAO from overruling a dispute within the arbiter's exclusive window", async function() {
            // 1. Verify we are in the Dispute stage
            expect(await project.stage()).to.equal(Stage.Dispute);

            // 2. DO NOT fast-forward time. The arbiter is still within their window.
            await expect(project.connect(timelock).daoOverrule(10, "too_early"))
                .to.be.revertedWith("DAO can only overrule an open ruling or a silent arbiter");

            // 3. Its last moment is still the arbiter's
            await time.setNextBlockTimestamp((await project.disputeStarted()) + APPEAL_PERIOD);
            await expect(project.connect(timelock).daoOverrule(10, "too_early"))
                .to.be.revertedWith("DAO can only overrule an open ruling or a silent arbiter");
        });
    });

    describe("Fund Handling Mechanisms", function() {
        it("takes direct ETH transfers via receive() in NativeProject as locked funding", async function() {
            // No parties named yet, so no duration either
            const tx = await economy.connect(author).createProject(
                "Native Receive Test", ethers.ZeroAddress, ethers.ZeroAddress, "t", "r", "d", 0
            );
            const receipt = await tx.wait();
            const projectAddress = receipt.logs.find(log => log.eventName === 'NewProject').args.contractAddress;
            const project = await ethers.getContractAt("NativeProject", projectAddress);

            const fundingAmount = ethers.parseEther("2.5");
            const userBalanceBefore = await ethers.provider.getBalance(user1.address);

            const sendTx = await user1.sendTransaction({
                to: projectAddress,
                value: fundingAmount
            });
            await sendTx.wait();

            const sendReceipt = await ethers.provider.getTransactionReceipt(sendTx.hash);
            const gasUsed = sendReceipt.gasUsed * sendTx.gasPrice;

            expect(await project.projectValue()).to.equal(fundingAmount);
            const contribution = await project.contributions(user1.address);
            expect(contribution.total).to.equal(fundingAmount);
            expect(await ethers.provider.getBalance(user1.address)).to.equal(userBalanceBefore - fundingAmount - gasUsed);
        });

        it("lets the DAO sweep orphaned ERC20 tokens without touching the shares or the deposits", async function() {
            const { project, fundingAmount, arbitrationFee } = await setupDisputedProject();
            const projectAddress = await project.getAddress();
            const orphanedAmount = ethers.parseEther("123");

            // User accidentally sends tokens directly
            await testToken.connect(user1).transfer(projectAddress, orphanedAmount);

            const totalBalance = await testToken.balanceOf(projectAddress);
            // In a dispute the project holds the contributions and both sides' deposits
            const tracked = fundingAmount + 2n * arbitrationFee;

            expect(await project.projectValue()).to.equal(fundingAmount);
            expect(await project.escrowed()).to.equal(tracked);
            expect(totalBalance).to.equal(tracked + orphanedAmount);

            // A non-timelock account cannot sweep
            await expect(project.connect(author).sweepOrphanedTokens(await testToken.getAddress()))
                .to.be.revertedWith("Only the DAO Timelock can sweep tokens.");

            // Timelock sweeps the tokens to the DAO treasury (Registry)
            const registryBalanceBefore = await testToken.balanceOf(registry.address);
            await project.connect(timelock).sweepOrphanedTokens(await testToken.getAddress());
            const registryBalanceAfter = await testToken.balanceOf(registry.address);

            // Verify balances and state
            expect(registryBalanceAfter).to.equal(registryBalanceBefore + orphanedAmount);
            expect(await testToken.balanceOf(projectAddress)).to.equal(tracked);
            expect(await project.escrowed()).to.equal(tracked);
            expect(await project.projectValue()).to.equal(fundingAmount); // Unchanged
        });

        it("still sweeps orphaned tokens after payouts have left the project", async function() {
            const project = await P.createProject(economy, { author, contractor, arbiter, token: testToken, name: "Sweep after payout" });
            const projectAddress = await project.getAddress();

            // 20% immediate, released to the contractor at signing
            const fundingAmount = ethers.parseEther("1000");
            await P.fund(project, user1, fundingAmount, 2000);
            await P.sign(project, contractor);

            // The immediate 200 has left, fees included; the locked 800 is what the project still owes
            const owed = fundingAmount - fundingAmount * 2000n / 10000n;
            expect(await project.escrowed()).to.equal(owed);
            expect(await testToken.balanceOf(projectAddress)).to.equal(owed);

            const orphanedAmount = ethers.parseEther("7");
            await testToken.connect(user1).transfer(projectAddress, orphanedAmount);
            const registryBefore = await testToken.balanceOf(registry.address);
            await project.connect(timelock).sweepOrphanedTokens(await testToken.getAddress());
            expect(await testToken.balanceOf(registry.address)).to.equal(registryBefore + orphanedAmount);
            expect(await testToken.balanceOf(projectAddress)).to.equal(owed);

            // Everything owed can still be paid out: nobody disputes, so the locked 800 is the contractor's
            await P.release(project, contractor);
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(owed));
            expect(await project.escrowed()).to.equal(0);
            expect(await testToken.balanceOf(projectAddress)).to.equal(0);
        });

        it("refunds whatever is sent above the deposit when disputing and when contesting", async function() {
            const project = await P.createProject(economy, { author, contractor, arbiter, name: "Overpay" });

            const fundingAmount = ethers.parseEther("2");
            await P.fund(project, user1, fundingAmount);
            await P.sign(project, contractor);
            await project.connect(contractor).declareDone();

            const deposit = (fundingAmount * ARBITRATION_FEE_BPS) / 10000n;
            const overpay = ethers.parseEther("1");
            await expect(project.connect(user1).dispute({ value: deposit + overpay }))
                .to.changeEtherBalances([user1, project], [-deposit, deposit]);

            await P.passReview(project);
            // The contractor matches the backer's deposit, and keeps anything sent above it
            await expect(project.connect(contractor).contest({ value: deposit + overpay }))
                .to.changeEtherBalances([contractor, project], [-deposit, deposit]);
            expect(await project.contractorDeposit()).to.equal(deposit);
        });
    });
});
// appeals.test.js
