const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("./helpers/projects");
const { Stage } = P;

/**
 * Comprehensive Contribution & Withdrawal Tests
 *
 * These tests exhaustively cover all contribution and withdrawal scenarios,
 * especially edge cases around:
 * - Multiple contributions from same backer
 * - Mixed immediate release percentages
 * - Rounding errors
 * - Pre-signing vs post-signing withdrawals
 */
describe("Comprehensive Contribution & Withdrawal Tests", function () {
    let economy, testToken;
    let timelock, author, contractor, arbiter, backer1, backer2, backer3;

    const ARBITRATION_FEE_BPS = 100n; // 1%
    const PLATFORM_FEE_BPS = 250n;
    const AUTHOR_FEE_BPS = 500n;
    const PROJECT_THRESHOLD = ethers.parseEther("1000");

    const sum = (xs) => xs.reduce((a, b) => a + b, 0n);
    const platformFee = (x) => (x * PLATFORM_FEE_BPS + 9999n) / 10000n; // rounds up
    const authorFee = (x) => ((x - platformFee(x)) * AUTHOR_FEE_BPS) / 10000n;
    // What the contractor receives of a payout of x
    const net = (x) => x - platformFee(x) - authorFee(x);
    // What the contractor receives of the immediate portions at signing: no platform fee is taken on
    // them, and the author's fee is computed on the whole amount
    const advance = (x) => x - (x * AUTHOR_FEE_BPS) / 10000n;
    // What a backer puts down to dispute a locked share
    const deposit = (locked) => (locked * ARBITRATION_FEE_BPS) / 10000n;
    // A ruling of `percent` divides a disputed share or a deposit between the two sides
    const toContractor = (x, percent) => (x * percent) / 100n;
    const toBacker = (x, percent) => (x * (100n - percent)) / 100n;

    const createERC20Project = () => P.createProject(economy, { name: "Test Project", author, contractor, arbiter, token: testToken });
    const createNativeProject = () => P.createProject(economy, { name: "Test Project", author, contractor, arbiter });
    const held = async (project) => P.balanceOf(project, await project.getAddress());

    async function ruleAndFinalize(project, percent) {
        await project.connect(arbiter).arbitrate(percent, "ruling_hash");
        await time.increaseTo((await project.appealEnds()) + 1n);
        return project.finalizeArbitration();
    }

    beforeEach(async function () {
        const f = await P.economyFixture({
            arbitrationFeeBps: ARBITRATION_FEE_BPS, platformFeeBps: PLATFORM_FEE_BPS, authorFeeBps: AUTHOR_FEE_BPS
        });
        ({ economy, timelock } = f);
        testToken = f.token;
        [, , , , author, contractor, arbiter, backer1, backer2, backer3] = await ethers.getSigners();

        await economy.connect(timelock).setProjectThreshold(PROJECT_THRESHOLD);
        await f.rep.mint(author.address, PROJECT_THRESHOLD);

        for (const s of [backer1, backer2, backer3, contractor]) {
            await testToken.transfer(s.address, ethers.parseEther("100000"));
        }
    });

    describe("Multiple Contributions from Same Backer (ERC20)", function() {

        it("a backer who contributed twice with different immediate portions withdraws everything before signing", async function() {
            // Regression: this withdrawal once reverted when the two contributions had different immediate portions
            const project = await createERC20Project();

            // First contribution: 1000 tokens with 0% immediate
            const contrib1 = ethers.parseEther("1000");
            await testToken.connect(backer1).approve(await project.getAddress(), contrib1);
            await project.connect(backer1).sendFunds(contrib1);

            // Second contribution: 500 tokens with 20% immediate (max allowed)
            const contrib2 = ethers.parseEther("500");
            const immediate2Bps = 2000n; // 20%
            await testToken.connect(backer1).approve(await project.getAddress(), contrib2);
            await project.connect(backer1).sendFundsWithImmediate(contrib2, immediate2Bps);

            // Verify state after contributions
            const contribData = await project.contributions(backer1.address);
            const totalContrib = contrib1 + contrib2; // 1500
            expect(contribData.total).to.equal(totalContrib);

            // Contrib1: 1000 at 0% immediate = 0 immediate, 1000 locked
            // Contrib2: 500 at 20% immediate = 100 immediate, 400 locked
            // Total immediate = 100, locked = 1400
            const expectedImmediate = (contrib2 * immediate2Bps) / 10000n; // 100
            const expectedLocked = contrib1 + contrib2 - expectedImmediate; // 1400

            expect(contribData.immediate).to.equal(expectedImmediate);
            expect(contribData.locked).to.equal(expectedLocked);

            // Now try to withdraw BEFORE signing
            const balanceBefore = await testToken.balanceOf(backer1.address);

            // This should NOT revert
            await project.connect(backer1).withdrawAsContributor();

            const balanceAfter = await testToken.balanceOf(backer1.address);

            // Should get full amount back (pre-signing)
            expect(balanceAfter - balanceBefore).to.equal(totalContrib);

            // Contract should have zero balance
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("several contributions with no immediate portion add up and withdraw in full", async function() {
            const project = await createERC20Project();

            const contrib1 = ethers.parseEther("500");
            const contrib2 = ethers.parseEther("300");
            const contrib3 = ethers.parseEther("200");
            const total = contrib1 + contrib2 + contrib3;

            await testToken.connect(backer1).approve(await project.getAddress(), total);
            await project.connect(backer1).sendFunds(contrib1);
            await project.connect(backer1).sendFunds(contrib2);
            await project.connect(backer1).sendFunds(contrib3);

            // Verify totals
            expect(await project.projectValue()).to.equal(total);
            expect(await project.totalLocked()).to.equal(total);
            expect(await project.totalImmediate()).to.equal(0);

            const contribData = await project.contributions(backer1.address);
            expect(contribData.total).to.equal(total);
            expect(contribData.immediate).to.equal(0);
            expect(contribData.locked).to.equal(total);

            // Withdraw
            const balanceBefore = await testToken.balanceOf(backer1.address);
            await project.connect(backer1).withdrawAsContributor();
            const balanceAfter = await testToken.balanceOf(backer1.address);

            expect(balanceAfter - balanceBefore).to.equal(total);
        });

        it("several contributions at the maximum immediate portion (20%) add up and withdraw in full", async function() {
            const project = await createERC20Project();

            const maxImmediateBps = 2000n; // 20%
            const contrib1 = ethers.parseEther("500");
            const contrib2 = ethers.parseEther("300");
            const total = contrib1 + contrib2;
            const expectedImmediate = (total * maxImmediateBps) / 10000n;
            const expectedLocked = total - expectedImmediate;

            await testToken.connect(backer1).approve(await project.getAddress(), total);
            await project.connect(backer1).sendFundsWithImmediate(contrib1, maxImmediateBps);
            await project.connect(backer1).sendFundsWithImmediate(contrib2, maxImmediateBps);

            // Verify totals
            expect(await project.projectValue()).to.equal(total);
            expect(await project.totalImmediate()).to.equal(expectedImmediate);
            expect(await project.totalLocked()).to.equal(expectedLocked);

            const contribData = await project.contributions(backer1.address);
            expect(contribData.total).to.equal(total);
            expect(contribData.immediate).to.equal(expectedImmediate);
            expect(contribData.locked).to.equal(expectedLocked);

            // Withdraw
            await project.connect(backer1).withdrawAsContributor();
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("a 20% immediate contribution followed by a 0% one keeps the right totals", async function() {
            const project = await createERC20Project();

            // First: 1000 with 20% immediate = 200 immediate, 800 locked
            const contrib1 = ethers.parseEther("1000");
            const immediate1Bps = 2000n;

            // Second: 1000 with 0% immediate = 0 immediate, 1000 locked
            const contrib2 = ethers.parseEther("1000");

            const total = contrib1 + contrib2; // 2000
            const immediate1 = (contrib1 * immediate1Bps) / 10000n; // 200
            // Total immediate = 200, locked = 1800

            await testToken.connect(backer1).approve(await project.getAddress(), total);
            await project.connect(backer1).sendFundsWithImmediate(contrib1, immediate1Bps);
            await project.connect(backer1).sendFunds(contrib2);

            expect(await project.totalImmediate()).to.equal(immediate1);
            expect(await project.totalLocked()).to.equal(total - immediate1);

            // Withdraw pre-signing
            await project.connect(backer1).withdrawAsContributor();
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("a 0% contribution followed by a 20% immediate one keeps the right totals", async function() {
            const project = await createERC20Project();

            // First: 1000 with 0% immediate = 0 immediate, 1000 locked
            const contrib1 = ethers.parseEther("1000");

            // Second: 1000 with 20% immediate = 200 immediate, 800 locked
            const contrib2 = ethers.parseEther("1000");
            const immediate2Bps = 2000n;

            const total = contrib1 + contrib2; // 2000
            const immediate2 = (contrib2 * immediate2Bps) / 10000n; // 200

            await testToken.connect(backer1).approve(await project.getAddress(), total);
            await project.connect(backer1).sendFunds(contrib1);
            await project.connect(backer1).sendFundsWithImmediate(contrib2, immediate2Bps);

            expect(await project.totalImmediate()).to.equal(immediate2);
            expect(await project.totalLocked()).to.equal(total - immediate2);

            // Withdraw pre-signing
            await project.connect(backer1).withdrawAsContributor();
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });
    });

    describe("Withdrawal After Signing with Mixed Immediates", function() {

        it("after signing and a reimbursement the backer gets the locked part back, not the immediate part", async function() {
            const project = await createERC20Project();

            // Two contributions with different immediates
            const contrib1 = ethers.parseEther("1000"); // 0% immediate
            const contrib2 = ethers.parseEther("500");  // 20% immediate
            const immediate2 = (contrib2 * 2000n) / 10000n; // 100
            const total = contrib1 + contrib2; // 1500
            const totalImmediate = immediate2; // 100
            const totalLocked = total - totalImmediate; // 1400

            await testToken.connect(backer1).approve(await project.getAddress(), total);
            await project.connect(backer1).sendFunds(contrib1);
            await project.connect(backer1).sendFundsWithImmediate(contrib2, 2000n);

            // Sign contract: the contractor puts nothing down and is paid the immediate part less the
            // author fee. No platform fee is taken on it.
            const contractorBefore = await testToken.balanceOf(contractor.address);
            await P.sign(project, contractor);
            expect((await testToken.balanceOf(contractor.address)) - contractorBefore).to.equal(advance(totalImmediate));

            // Immediate released to contractor
            expect(await project.immediateReleased()).to.equal(totalImmediate);
            expect(await held(project)).to.equal(totalLocked);

            // Now reimburse (project closed with 0% to contractor)
            await project.connect(contractor).reimburse();

            // Backer withdraws - should get only locked portion back
            const balanceBefore = await testToken.balanceOf(backer1.address);
            await project.connect(backer1).withdrawAsContributor();
            const balanceAfter = await testToken.balanceOf(backer1.address);

            // Should get full locked amount back (reimburse = 0% to contractor)
            expect(balanceAfter - balanceBefore).to.equal(totalLocked);
            // The locked part came back in full and the immediate part is not counted: nothing spent
            expect(await project.spentBy(backer1.address)).to.equal(0n);

            // Zero balance
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("a ruling divides the locked total of a backer who contributed twice", async function() {
            const project = await createERC20Project();

            // Multiple contributions with mixed immediates
            const contrib1 = ethers.parseEther("600");  // 0% immediate -> 600 locked
            const contrib2 = ethers.parseEther("400");  // 20% immediate -> 320 locked, 80 immediate
            const immediate2 = (contrib2 * 2000n) / 10000n; // 80
            const total = contrib1 + contrib2; // 1000
            const totalImmediate = immediate2; // 80
            const totalLocked = total - totalImmediate; // 920
            const arbitrationFee = (totalLocked * ARBITRATION_FEE_BPS) / 10000n; // 9.2: on the locked total

            await testToken.connect(backer1).approve(await project.getAddress(), total);
            await project.connect(backer1).sendFunds(contrib1);
            await project.connect(backer1).sendFundsWithImmediate(contrib2, 2000n);

            await P.sign(project, contractor);

            // Dispute and arbitrate at 50%
            const beforeDispute = await testToken.balanceOf(backer1.address);
            await P.toDispute(project, contractor, [backer1]);
            expect(beforeDispute - (await testToken.balanceOf(backer1.address))).to.equal(arbitrationFee);
            expect(await project.totalDisputed()).to.equal(totalLocked);
            expect(await project.contractorDeposit()).to.equal(arbitrationFee);

            // The contractor's half of the deposit comes back when the ruling is finalized
            expect(await P.gained(project, contractor, () => ruleAndFinalize(project, 50), false))
                .to.equal((arbitrationFee * 50n) / 100n);

            // 50% of the locked total and 50% of the deposit to the backer
            const backerRefund = (totalLocked * 50n) / 100n + (arbitrationFee * 50n) / 100n;

            // Withdraw
            const balanceBefore = await testToken.balanceOf(backer1.address);
            await project.connect(backer1).withdrawAsContributor();
            const balanceAfter = await testToken.balanceOf(backer1.address);

            expect(balanceAfter - balanceBefore).to.equal(backerRefund);

            // Contractor withdraws
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net((totalLocked * 50n) / 100n));

            // Zero balance
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });
    });

    describe("Rounding Edge Cases", function() {

        it("a contribution of 1 wei is accepted and withdrawn", async function() {
            const project = await createERC20Project();

            // This is probably too small to be practical, but shouldn't break
            const smallAmount = 1n;
            await testToken.connect(backer1).approve(await project.getAddress(), smallAmount);
            await project.connect(backer1).sendFunds(smallAmount);

            expect(await project.projectValue()).to.equal(smallAmount);

            await project.connect(backer1).withdrawAsContributor();
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("an amount whose immediate portion doesn't divide evenly leaves no dust on withdrawal", async function() {
            const project = await createERC20Project();

            // 1000000000000000001 wei (1 ether + 1 wei) with 10% immediate
            // This should create rounding
            const oddAmount = ethers.parseEther("1") + 1n;
            const immediateBps = 1000n; // 10%

            await testToken.connect(backer1).approve(await project.getAddress(), oddAmount);
            await project.connect(backer1).sendFundsWithImmediate(oddAmount, immediateBps);

            const immediateAmount = (oddAmount * immediateBps) / 10000n;
            const lockedAmount = oddAmount - immediateAmount;

            expect(await project.totalImmediate()).to.equal(immediateAmount);
            expect(await project.totalLocked()).to.equal(lockedAmount);

            // Withdraw
            await project.connect(backer1).withdrawAsContributor();

            // Should have zero balance (no dust)
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("three backers whose amounts don't divide evenly are all paid after a 33% ruling, with only rounding dust left", async function() {
            const project = await createERC20Project();

            // About 100 in total, with odd wei so that 33% of a share and of a deposit both round
            const shares = [
                ethers.parseEther("33") + 3333n,
                ethers.parseEther("33") + 3337n,
                ethers.parseEther("34") + 3331n
            ];
            const backers = [backer1, backer2, backer3];
            const total = sum(shares);
            const arbitrationFee = sum(shares.map(deposit));

            for (let i = 0; i < 3; i++) {
                await testToken.connect(backers[i]).approve(await project.getAddress(), shares[i]);
                await project.connect(backers[i]).sendFunds(shares[i]);
            }

            await P.sign(project, contractor);

            // Every backer disputes, the contractor contests, and the ruling is 33% (creates more rounding)
            await P.toDispute(project, contractor, backers);
            expect(await project.totalDisputed()).to.equal(total);
            expect(await project.arbitrationFee()).to.equal(arbitrationFee);
            expect(await held(project)).to.equal(total + 2n * arbitrationFee);

            expect(await P.gained(project, contractor, () => ruleAndFinalize(project, 33), false))
                .to.equal(toContractor(arbitrationFee, 33n));

            // All withdraw: the project holds enough for every one of them
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(toContractor(total, 33n)));
            let paidToBackers = 0n;
            for (let i = 0; i < 3; i++) {
                const back = toBacker(shares[i], 33n) + toBacker(deposit(shares[i]), 33n);
                expect(await P.gained(project, backers[i], () => project.connect(backers[i]).withdrawAsContributor())).to.equal(back);
                paidToBackers += back;
            }

            // What came in, less the arbiter fee and what each side took out: the divisions rounded
            // down, so a few wei stay behind and nothing is owed
            const left = total + 2n * arbitrationFee
                - arbitrationFee - toContractor(arbitrationFee, 33n) - toContractor(total, 33n) - paidToBackers;
            expect(left).to.be.gt(0n);
            expect(left).to.be.lt(8n);
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(left);
        });
    });

    describe("Disputed and Released Shares with Multiple Contributions", function() {

        it("a backer disputes their locked amount, not their whole contribution, and needs no other backer to do it", async function() {
            const project = await createERC20Project();

            // Backer1: 1000 at 0% immediate -> 1000 locked, 1000 disputable
            // Backer2: 1000 at 20% immediate -> 800 locked, 800 disputable
            const contrib1 = ethers.parseEther("1000");
            const contrib2 = ethers.parseEther("1000");
            const immediate2 = (contrib2 * 2000n) / 10000n; // 200
            const locked2 = contrib2 - immediate2; // 800
            const deposit1 = (contrib1 * ARBITRATION_FEE_BPS) / 10000n; // 10
            const deposit2 = (locked2 * ARBITRATION_FEE_BPS) / 10000n; // 8

            await testToken.connect(backer1).approve(await project.getAddress(), contrib1);
            await testToken.connect(backer2).approve(await project.getAddress(), contrib2);

            await project.connect(backer1).sendFunds(contrib1);
            await project.connect(backer2).sendFundsWithImmediate(contrib2, 2000n);

            await P.sign(project, contractor);
            await project.connect(contractor).declareDone();

            // Backer1 disputes 1000 (55.5% of the 1800 locked)
            const backer1Before = await testToken.balanceOf(backer1.address);
            await expect(P.dispute(project, backer1)).to.emit(project, "ShareDisputed").withArgs(backer1.address, contrib1, deposit1);
            expect(backer1Before - (await testToken.balanceOf(backer1.address))).to.equal(deposit1);
            expect(await project.totalDisputed()).to.equal(contrib1);
            expect(await project.arbitrationFee()).to.equal(deposit1);

            // A dispute moves no stage by itself, whatever its weight: the contractor decides whether to contest
            expect(await project.stage()).to.equal(Stage.Review);

            // Backer2 disputes 800 (44.5% of 1800): the locked part only
            const backer2Before = await testToken.balanceOf(backer2.address);
            await expect(P.dispute(project, backer2)).to.emit(project, "ShareDisputed").withArgs(backer2.address, locked2, deposit2);
            expect(backer2Before - (await testToken.balanceOf(backer2.address))).to.equal(deposit2);
            expect(await project.totalDisputed()).to.equal(contrib1 + locked2);
            expect(await project.arbitrationFee()).to.equal(deposit1 + deposit2);
            expect(await project.stage()).to.equal(Stage.Review);

            // The contractor contests by matching both deposits: now the project is in dispute
            await P.passReview(project);
            const contractorBefore = await testToken.balanceOf(contractor.address);
            await P.contest(project, contractor);
            expect(contractorBefore - (await testToken.balanceOf(contractor.address))).to.equal(deposit1 + deposit2);
            expect(await project.stage()).to.equal(Stage.Dispute);
        });

        it("the share released when nobody disputes is the backer's locked total across contributions", async function() {
            const project = await createERC20Project();

            // Same backer makes multiple contributions
            // Contrib1: 600 at 0% -> 600 locked
            // Contrib2: 400 at 20% -> 320 locked
            // Total locked = 920, that's what the dispute window releases

            const contrib1 = ethers.parseEther("600");
            const contrib2 = ethers.parseEther("400");
            const immediate2 = (contrib2 * 2000n) / 10000n; // 80
            const locked2 = contrib2 - immediate2; // 320
            const totalLocked = contrib1 + locked2; // 920

            await testToken.connect(backer1).approve(await project.getAddress(), contrib1 + contrib2);
            await project.connect(backer1).sendFunds(contrib1);
            await project.connect(backer1).sendFundsWithImmediate(contrib2, 2000n);

            await P.sign(project, contractor);

            // The window passes in silence: the locked total (920) becomes the contractor's
            await project.connect(contractor).declareDone();
            await P.passReview(project);
            await expect(project.closeReview()).to.emit(project, "UndisputedReleased").withArgs(totalLocked);
            expect(await project.availableToContractor()).to.equal(totalLocked);

            // Nothing was disputed, so the project closes there
            expect(await project.stage()).to.equal(Stage.Closed);

            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(totalLocked));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor())).to.equal(0n);
            // The backer spent the locked total: the immediate 80 paid at signing is not counted
            expect(await project.spentBy(backer1.address)).to.equal(totalLocked);
            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Native Project Multi-Contribution Scenarios", function() {

        it("several native contributions with different immediate portions withdraw in full before signing", async function() {
            const project = await createNativeProject();

            // First: 1 ETH at 0% immediate
            const contrib1 = ethers.parseEther("1");
            await project.connect(backer1).sendFunds({ value: contrib1 });

            // Second: 0.5 ETH at 20% immediate
            const contrib2 = ethers.parseEther("0.5");
            const immediate2 = (contrib2 * 2000n) / 10000n;
            await project.connect(backer1).sendFundsWithImmediate(2000, { value: contrib2 });

            const total = contrib1 + contrib2;
            expect(await project.projectValue()).to.equal(total);
            expect(await project.totalImmediate()).to.equal(immediate2);
            expect(await project.totalLocked()).to.equal(total - immediate2);

            // Withdraw pre-signing
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor())).to.equal(total);
            expect(await ethers.provider.getBalance(await project.getAddress())).to.equal(0);
        });

        it("a native project with mixed immediate portions holds nothing after a 60% ruling is paid out", async function() {
            const project = await createNativeProject();

            const contrib1 = ethers.parseEther("0.6");  // 0% immediate
            const contrib2 = ethers.parseEther("0.4");  // 20% immediate
            const immediate2 = (contrib2 * 2000n) / 10000n;
            const totalLocked = contrib1 + contrib2 - immediate2;
            const arbitrationFee = (totalLocked * ARBITRATION_FEE_BPS) / 10000n;

            await project.connect(backer1).sendFunds({ value: contrib1 });
            await project.connect(backer1).sendFundsWithImmediate(2000, { value: contrib2 });

            // Sign: nothing down, and the immediate part is paid less the author fee only
            expect(await P.gained(project, contractor, () => P.sign(project, contractor))).to.equal(advance(immediate2));

            // Dispute and arbitrate
            await P.toDispute(project, contractor, [backer1]);
            expect(await held(project)).to.equal(totalLocked + 2n * arbitrationFee);
            expect(await P.gained(project, contractor, () => ruleAndFinalize(project, 60), false))
                .to.equal((arbitrationFee * 60n) / 100n);

            // Withdraw all
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net((totalLocked * 60n) / 100n));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal((totalLocked * 40n) / 100n + (arbitrationFee * 40n) / 100n);

            // Zero balance
            expect(await ethers.provider.getBalance(await project.getAddress())).to.equal(0);
        });
    });

    describe("Pre-signing Withdrawal Edge Cases", function() {

        it("a backer withdraws in full in the Open stage (no parties set)", async function() {
            // Create project without setting parties (stage = Open)
            const project = await P.createProject(economy, { name: "Test", author, token: testToken, duration: 0 });
            const projectAddress = await project.getAddress();

            expect(await project.stage()).to.equal(Stage.Open);

            const amount = ethers.parseEther("100");
            await testToken.connect(backer1).approve(projectAddress, amount);
            await project.connect(backer1).sendFunds(amount);

            // Withdraw in Open stage
            const balanceBefore = await testToken.balanceOf(backer1.address);
            await project.connect(backer1).withdrawAsContributor();
            const balanceAfter = await testToken.balanceOf(backer1.address);

            expect(balanceAfter - balanceBefore).to.equal(amount);
        });

        it("a backer withdraws in full in the Pending stage (after parties set), immediate portion included", async function() {
            const project = await createERC20Project();
            expect(await project.stage()).to.equal(Stage.Pending);

            const amount = ethers.parseEther("100");
            await testToken.connect(backer1).approve(await project.getAddress(), amount);
            await project.connect(backer1).sendFundsWithImmediate(amount, 1500n); // 15% immediate

            // Withdraw in Pending stage (before signing)
            const balanceBefore = await testToken.balanceOf(backer1.address);
            await project.connect(backer1).withdrawAsContributor();
            const balanceAfter = await testToken.balanceOf(backer1.address);

            // Should get FULL amount back (not just locked portion)
            expect(balanceAfter - balanceBefore).to.equal(amount);
        });

        it("a backer can't withdraw in the Ongoing stage", async function() {
            const project = await createERC20Project();

            const amount = ethers.parseEther("100");
            await testToken.connect(backer1).approve(await project.getAddress(), amount);
            await project.connect(backer1).sendFunds(amount);

            // Sign to move to Ongoing
            await P.sign(project, contractor);

            expect(await project.stage()).to.equal(Stage.Ongoing);

            // Try to withdraw - should fail
            await expect(
                project.connect(backer1).withdrawAsContributor()
            ).to.be.revertedWith("Withdrawals only allowed when the project is open, pending or closed.");
        });

        it("a backer can't withdraw in the Review or Dispute stage", async function() {
            const project = await createERC20Project();

            const amount = ethers.parseEther("100");
            await testToken.connect(backer1).approve(await project.getAddress(), amount);
            await project.connect(backer1).sendFunds(amount);

            await P.sign(project, contractor);

            // The dispute window is open
            await project.connect(contractor).declareDone();
            await P.dispute(project, backer1);
            expect(await project.stage()).to.equal(Stage.Review);
            await expect(
                project.connect(backer1).withdrawAsContributor()
            ).to.be.revertedWith("Withdrawals only allowed when the project is open, pending or closed.");

            // Move to Dispute
            await P.passReview(project);
            await P.contest(project, contractor);
            expect(await project.stage()).to.equal(Stage.Dispute);

            // Try to withdraw - should fail
            await expect(
                project.connect(backer1).withdrawAsContributor()
            ).to.be.revertedWith("Withdrawals only allowed when the project is open, pending or closed.");
        });
    });

    describe("Actual Amount Storage (replaces weighted average)", function() {

        it("equal contributions at different immediate portions are stored as actual amounts", async function() {
            const project = await createERC20Project();

            // 500 at 0% + 500 at 20%
            // Immediate: 0 + 100 = 100
            // Locked: 500 + 400 = 900
            const contrib = ethers.parseEther("500");
            const immediateFrom2nd = (contrib * 2000n) / 10000n; // 100 ether

            await testToken.connect(backer1).approve(await project.getAddress(), contrib * 2n);
            await project.connect(backer1).sendFunds(contrib); // 0%
            await project.connect(backer1).sendFundsWithImmediate(contrib, 2000n); // 20%

            const contribData = await project.contributions(backer1.address);

            // Now stores actual amounts, not bps
            expect(contribData.total).to.equal(contrib * 2n);
            expect(contribData.immediate).to.equal(immediateFrom2nd); // 100 ether
            expect(contribData.locked).to.equal(contrib * 2n - immediateFrom2nd); // 900 ether

            expect(await project.totalImmediate()).to.equal(ethers.parseEther("100"));
            expect(await project.totalLocked()).to.equal(ethers.parseEther("900"));
        });

        it("unequal contributions at different immediate portions are stored as actual amounts", async function() {
            const project = await createERC20Project();

            // 100 at 10% + 900 at 20%
            // Immediate: 10 + 180 = 190
            // Locked: 90 + 720 = 810
            const contrib1 = ethers.parseEther("100");
            const contrib2 = ethers.parseEther("900");
            const immediate1 = (contrib1 * 1000n) / 10000n; // 10 ether
            const immediate2 = (contrib2 * 2000n) / 10000n; // 180 ether
            const totalImmediate = immediate1 + immediate2; // 190 ether
            const totalLocked = contrib1 + contrib2 - totalImmediate; // 810 ether

            await testToken.connect(backer1).approve(await project.getAddress(), contrib1 + contrib2);
            await project.connect(backer1).sendFundsWithImmediate(contrib1, 1000n); // 10%
            await project.connect(backer1).sendFundsWithImmediate(contrib2, 2000n); // 20%

            const contribData = await project.contributions(backer1.address);
            expect(contribData.total).to.equal(contrib1 + contrib2);
            expect(contribData.immediate).to.equal(totalImmediate);
            expect(contribData.locked).to.equal(totalLocked);

            expect(await project.totalImmediate()).to.equal(ethers.parseEther("190"));
            expect(await project.totalLocked()).to.equal(ethers.parseEther("810"));
        });
    });
});
