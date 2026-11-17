const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("./helpers/projects");
const { Stage } = P;

/**
 * Arbitration Fund Accounting Tests
 *
 * These tests verify that ALL funds are properly accounted for after a project closes.
 * Key invariants:
 * 1. The project never owes more than it holds: every withdrawal succeeds
 * 2. What stays behind after everyone has withdrawn is at most rounding dust
 * 3. Each party receives the mathematically correct amount
 *
 * The division (ProjectBase):
 * - Only locked shares can be disputed. A disputing backer deposits arbitrationFeeBps of their own
 *   locked share; the arbiter fee is the sum of those deposits, matched by the contractor to contest
 * - Undisputed locked shares are the contractor's when the dispute window closes
 * - A ruling of X gives the contractor X% of every disputed share (less platform and author fee) and
 *   X% of their deposit back
 * - Each disputing backer gets (100 - X)% of their share and of their deposit back
 * - The arbiter gets the arbiter fee less the platform fee
 * - The immediate portions are paid at signing less the author fee only: no platform fee, and they
 *   are not counted as the backer's spending
 * - Every division rounds down
 */
describe("Arbitration Fund Accounting", function () {
    let economy, testToken;
    let timelock, registry, author, contractor, arbiter, backer1, backer2, backer3;

    const ARBITRATION_FEE_BPS = 100n; // 1% for easy math
    const PLATFORM_FEE_BPS = 250n; // 2.5%
    const AUTHOR_FEE_BPS = 500n; // 5%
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
    // What a ruling of `percent` over these disputed shares leaves in the project once everyone has
    // withdrawn: the shares and both sides' deposits came in; the divided shares, the arbiter fee and
    // what each side keeps of its deposit went out
    const dust = (shares, percent) => {
        const disputed = sum(shares), fee = sum(shares.map(deposit));
        return disputed + 2n * fee
            - toContractor(disputed, percent) - sum(shares.map((s) => toBacker(s, percent)))
            - fee - toContractor(fee, percent) - sum(shares.map((s) => toBacker(deposit(s), percent)));
    };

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
        ({ economy, timelock, registry } = f);
        testToken = f.token;
        [, , , , author, contractor, arbiter, backer1, backer2, backer3] = await ethers.getSigners();

        await economy.connect(timelock).setProjectThreshold(PROJECT_THRESHOLD);
        // Mint reputation to author so they can create projects
        await f.rep.mint(author.address, PROJECT_THRESHOLD);

        for (const s of [backer1, backer2, backer3, contractor]) {
            await testToken.transfer(s.address, ethers.parseEther("10000"));
        }
    });

    describe("No Dispute Scenarios", function() {
        it("nobody disputes: the contractor gets every locked share less the fees and puts nothing down", async function() {
            const project = await createERC20Project();
            const fundingAmount = ethers.parseEther("1000");
            const totalLocked = fundingAmount; // No immediate release

            const contractorBefore = await testToken.balanceOf(contractor.address);
            const authorBefore = await testToken.balanceOf(author.address);
            const treasuryBefore = await testToken.balanceOf(registry.address);

            await P.fund(project, backer1, fundingAmount);
            await P.sign(project, contractor);
            expect(await testToken.balanceOf(contractor.address)).to.equal(contractorBefore);

            // The dispute window passes in silence
            await project.connect(contractor).declareDone();
            await P.passReview(project);
            await project.closeReview();
            expect(await project.stage()).to.equal(Stage.Closed);
            expect(await project.arbitrationFee()).to.equal(0n);
            expect(await project.availableToContractor()).to.equal(totalLocked);

            await project.connect(contractor).withdrawAsContractor();

            const platformFeeAmount = (totalLocked * PLATFORM_FEE_BPS) / 10000n;
            const remainder = totalLocked - platformFeeAmount;
            const authorFeeAmount = (remainder * AUTHOR_FEE_BPS) / 10000n;
            const expectedContractorNet = remainder - authorFeeAmount;

            expect((await testToken.balanceOf(contractor.address)) - contractorBefore).to.equal(expectedContractorNet);
            expect((await testToken.balanceOf(author.address)) - authorBefore).to.equal(authorFeeAmount);
            expect((await testToken.balanceOf(registry.address)) - treasuryBefore).to.equal(platformFeeAmount);

            // The backer can withdraw but gets nothing: the whole share went to the contractor
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor())).to.equal(0n);
            expect(await project.spentBy(backer1.address)).to.equal(fundingAmount);

            expect(await held(project)).to.equal(0n);
        });

        it("the contractor gives the work up: backers get every locked share back and the contractor is net zero", async function() {
            const project = await createERC20Project();
            const fundingAmount = ethers.parseEther("1000");

            const backer1Before = await testToken.balanceOf(backer1.address);
            const contractorBefore = await testToken.balanceOf(contractor.address);
            const treasuryBefore = await testToken.balanceOf(registry.address);

            await P.fund(project, backer1, fundingAmount);
            await P.sign(project, contractor);

            await project.connect(contractor).reimburse();
            expect(await project.stage()).to.equal(Stage.Closed);

            await project.connect(backer1).withdrawAsContributor();

            // Net zero: funded then refunded
            expect((await testToken.balanceOf(backer1.address)) - backer1Before).to.equal(0n);
            // The contractor put nothing down and earned nothing
            expect((await testToken.balanceOf(contractor.address)) - contractorBefore).to.equal(0n);
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
            expect((await testToken.balanceOf(registry.address)) - treasuryBefore).to.equal(0n);

            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Dispute Edge Cases", function() {
        it("a 0% ruling returns the backer's share and deposit in full, and the contractor pays the whole arbiter fee", async function() {
            const project = await createERC20Project();
            const fundingAmount = ethers.parseEther("1000");
            const totalLocked = fundingAmount;
            const arbitrationFee = (totalLocked * ARBITRATION_FEE_BPS) / 10000n; // 10

            const backer1Before = await testToken.balanceOf(backer1.address);
            const contractorBefore = await testToken.balanceOf(contractor.address);
            const arbiterBefore = await testToken.balanceOf(arbiter.address);
            const treasuryBefore = await testToken.balanceOf(registry.address);

            await P.fund(project, backer1, fundingAmount);
            await P.sign(project, contractor);
            await P.toDispute(project, contractor, [backer1]);
            expect(await project.arbitrationFee()).to.equal(arbitrationFee);
            expect(await project.contractorDeposit()).to.equal(arbitrationFee);
            // Both deposits sit in the project next to the disputed share
            expect(await held(project)).to.equal(totalLocked + 2n * arbitrationFee);

            await ruleAndFinalize(project, 0);

            await project.connect(backer1).withdrawAsContributor();
            await expect(project.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");

            // The backer lost nothing: share and deposit both came back
            expect((await testToken.balanceOf(backer1.address)) - backer1Before).to.equal(0n);
            // The contractor lost the dispute, and with it the whole deposit
            expect((await testToken.balanceOf(contractor.address)) - contractorBefore).to.equal(-arbitrationFee);
            // The arbiter gets the fee less the platform fee
            const feeToTreasury = (arbitrationFee * PLATFORM_FEE_BPS) / 10000n;
            expect((await testToken.balanceOf(arbiter.address)) - arbiterBefore).to.equal(arbitrationFee - feeToTreasury);
            expect((await testToken.balanceOf(registry.address)) - treasuryBefore).to.equal(feeToTreasury);

            expect(await held(project)).to.equal(0n);
        });

        it("a 100% ruling gives the contractor the whole share less fees and the deposit back, and the backer pays the whole arbiter fee", async function() {
            const project = await createERC20Project();
            const fundingAmount = ethers.parseEther("1000");
            const totalLocked = fundingAmount;
            const arbitrationFee = (totalLocked * ARBITRATION_FEE_BPS) / 10000n;

            const backer1Before = await testToken.balanceOf(backer1.address);
            const contractorBefore = await testToken.balanceOf(contractor.address);
            const arbiterBefore = await testToken.balanceOf(arbiter.address);
            const authorBefore = await testToken.balanceOf(author.address);
            const treasuryBefore = await testToken.balanceOf(registry.address);

            await P.fund(project, backer1, fundingAmount);
            await P.sign(project, contractor);
            await P.toDispute(project, contractor, [backer1]);

            await ruleAndFinalize(project, 100);

            await project.connect(contractor).withdrawAsContractor();
            // The backer can withdraw but gets nothing
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor())).to.equal(0n);

            const platformFeeAmount = (totalLocked * PLATFORM_FEE_BPS) / 10000n;
            const remainder = totalLocked - platformFeeAmount;
            const authorFeeAmount = (remainder * AUTHOR_FEE_BPS) / 10000n;
            const expectedContractorNet = remainder - authorFeeAmount;
            const feeToTreasury = (arbitrationFee * PLATFORM_FEE_BPS) / 10000n;

            // The contractor's deposit came back whole, so the net change is the earnings alone
            expect((await testToken.balanceOf(contractor.address)) - contractorBefore).to.equal(expectedContractorNet);
            // The backer lost the share and the deposit
            expect(backer1Before - (await testToken.balanceOf(backer1.address))).to.equal(fundingAmount + arbitrationFee);
            expect((await testToken.balanceOf(arbiter.address)) - arbiterBefore).to.equal(arbitrationFee - feeToTreasury);
            expect((await testToken.balanceOf(author.address)) - authorBefore).to.equal(authorFeeAmount);
            expect((await testToken.balanceOf(registry.address)) - treasuryBefore).to.equal(platformFeeAmount + feeToTreasury);

            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Immediate Release Scenarios", function() {
        it("a 90% ruling divides only the locked part: the immediate part was paid at signing", async function() {
            const project = await createERC20Project();
            const fundingAmount = ethers.parseEther("1000");
            const immediateBps = 1000n; // 10% immediate
            const immediateAmount = (fundingAmount * immediateBps) / 10000n; // 100
            const totalLocked = fundingAmount - immediateAmount; // 900
            const arbitrationFee = (totalLocked * ARBITRATION_FEE_BPS) / 10000n; // 9, on the locked part only

            const contractorBefore = await testToken.balanceOf(contractor.address);
            const backer1Before = await testToken.balanceOf(backer1.address);
            const arbiterBefore = await testToken.balanceOf(arbiter.address);

            await P.fund(project, backer1, fundingAmount, immediateBps);

            // Sign: the immediate part is released here. It pays no platform fee, and the author fee
            // is computed on the whole of it
            await P.sign(project, contractor);
            const immediateAuthorFee = (immediateAmount * AUTHOR_FEE_BPS) / 10000n; // 5
            const immediateNet = immediateAmount - immediateAuthorFee; // 95
            expect((await testToken.balanceOf(contractor.address)) - contractorBefore).to.equal(immediateNet);

            await P.toDispute(project, contractor, [backer1]);
            expect(await project.totalDisputed()).to.equal(totalLocked);
            expect(await project.arbitrationFee()).to.equal(arbitrationFee);

            await ruleAndFinalize(project, 90);

            await project.connect(contractor).withdrawAsContractor();
            await project.connect(backer1).withdrawAsContributor();

            // Contractor: 90% of the disputed share less fees, and 90% of the deposit back
            const contractorEntitlement = (totalLocked * 90n) / 100n; // 810
            const platformFeeAmount = (contractorEntitlement * PLATFORM_FEE_BPS) / 10000n;
            const remainder = contractorEntitlement - platformFeeAmount;
            const authorFeeAmount = (remainder * AUTHOR_FEE_BPS) / 10000n;
            const contractorNet = remainder - authorFeeAmount;
            const contractorDepositBack = (arbitrationFee * 90n) / 100n; // 8.1

            // Backer: 10% of the disputed share and 10% of the deposit
            const backerRefund = (totalLocked * 10n) / 100n; // 90
            const backerDepositBack = (arbitrationFee * 10n) / 100n; // 0.9

            expect((await testToken.balanceOf(contractor.address)) - contractorBefore)
                .to.equal(immediateNet + contractorNet - arbitrationFee + contractorDepositBack);
            expect(backer1Before - (await testToken.balanceOf(backer1.address)))
                .to.equal(fundingAmount - backerRefund + arbitrationFee - backerDepositBack);
            expect((await testToken.balanceOf(arbiter.address)) - arbiterBefore)
                .to.equal(arbitrationFee - (arbitrationFee * PLATFORM_FEE_BPS) / 10000n);
            // What the backer spent: the 90% of the share and the 90% of the deposit. The immediate
            // part is not counted
            expect(await project.spentBy(backer1.address))
                .to.equal(totalLocked - backerRefund + arbitrationFee - backerDepositBack);

            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Multiple Backers with Different Proportions", function() {
        it("one ruling divides each disputed share and each deposit by the same percent", async function() {
            const project = await createERC20Project();
            const funding1 = ethers.parseEther("600"); // 60%
            const funding2 = ethers.parseEther("400"); // 40%
            const totalLocked = funding1 + funding2; // No immediate
            const deposit1 = (funding1 * ARBITRATION_FEE_BPS) / 10000n; // 6
            const deposit2 = (funding2 * ARBITRATION_FEE_BPS) / 10000n; // 4
            const arbitrationFee = deposit1 + deposit2;

            const backer1Before = await testToken.balanceOf(backer1.address);
            const backer2Before = await testToken.balanceOf(backer2.address);
            const contractorBefore = await testToken.balanceOf(contractor.address);
            const arbiterBefore = await testToken.balanceOf(arbiter.address);

            await P.fund(project, backer1, funding1);
            await P.fund(project, backer2, funding2);
            await P.sign(project, contractor);

            await P.toDispute(project, contractor, [backer1, backer2]);
            expect(await project.depositOf(backer1.address)).to.equal(deposit1);
            expect(await project.depositOf(backer2.address)).to.equal(deposit2);
            expect(await project.arbitrationFee()).to.equal(arbitrationFee);

            await ruleAndFinalize(project, 50);

            await project.connect(contractor).withdrawAsContractor();
            await project.connect(backer1).withdrawAsContributor();
            await project.connect(backer2).withdrawAsContributor();

            // Each backer gets half of their own share and half of their own deposit
            const backer1Back = (funding1 * 50n) / 100n + (deposit1 * 50n) / 100n;
            const backer2Back = (funding2 * 50n) / 100n + (deposit2 * 50n) / 100n;
            expect(backer1Before - (await testToken.balanceOf(backer1.address))).to.equal(funding1 + deposit1 - backer1Back);
            expect(backer2Before - (await testToken.balanceOf(backer2.address))).to.equal(funding2 + deposit2 - backer2Back);

            // The contractor gets half of the disputed total less fees, and pays half of the arbiter fee
            expect((await testToken.balanceOf(contractor.address)) - contractorBefore)
                .to.equal(net((totalLocked * 50n) / 100n) - arbitrationFee + (arbitrationFee * 50n) / 100n);
            expect((await testToken.balanceOf(arbiter.address)) - arbiterBefore).to.equal(arbitrationFee - platformFee(arbitrationFee));

            expect(await held(project)).to.equal(0n);
        });

        it("backers with different immediate portions are each ruled on their own locked amount", async function() {
            const project = await createERC20Project();

            // Backer1: 600 with 10% immediate (540 locked)
            // Backer2: 400 with 20% immediate (320 locked) - max allowed is 20%
            const funding1 = ethers.parseEther("600");
            const funding2 = ethers.parseEther("400");
            const immediate1Bps = 1000n; // 10%
            const immediate2Bps = 2000n; // 20% (max allowed)

            const immediate1 = (funding1 * immediate1Bps) / 10000n; // 60
            const immediate2 = (funding2 * immediate2Bps) / 10000n; // 80
            const locked1 = funding1 - immediate1; // 540
            const locked2 = funding2 - immediate2; // 320
            const totalLocked = locked1 + locked2; // 860
            const deposit1 = (locked1 * ARBITRATION_FEE_BPS) / 10000n; // 5.4
            const deposit2 = (locked2 * ARBITRATION_FEE_BPS) / 10000n; // 3.2
            const arbitrationFee = deposit1 + deposit2; // 8.6

            const backer1Before = await testToken.balanceOf(backer1.address);
            const backer2Before = await testToken.balanceOf(backer2.address);
            const contractorBefore = await testToken.balanceOf(contractor.address);

            await P.fund(project, backer1, funding1, immediate1Bps);
            await P.fund(project, backer2, funding2, immediate2Bps);
            await P.sign(project, contractor);

            await P.toDispute(project, contractor, [backer1, backer2]);
            expect(await project.totalDisputed()).to.equal(totalLocked);
            expect(await project.arbitrationFee()).to.equal(arbitrationFee);

            await ruleAndFinalize(project, 40);

            await project.connect(contractor).withdrawAsContractor();
            await project.connect(backer1).withdrawAsContributor();
            await project.connect(backer2).withdrawAsContributor();

            // Each backer gets 60% (100-40) of their LOCKED amount and of their deposit
            const backer1Back = (locked1 * 60n) / 100n + (deposit1 * 60n) / 100n;
            const backer2Back = (locked2 * 60n) / 100n + (deposit2 * 60n) / 100n;

            // Backer loss = total funded + deposit - what came back
            expect(backer1Before - (await testToken.balanceOf(backer1.address))).to.equal(funding1 + deposit1 - backer1Back);
            expect(backer2Before - (await testToken.balanceOf(backer2.address))).to.equal(funding2 + deposit2 - backer2Back);

            // The contractor: both immediate parts at signing (less the author fee only), 40% of the
            // locked total, 40% of the deposit back
            expect((await testToken.balanceOf(contractor.address)) - contractorBefore).to.equal(
                advance(immediate1 + immediate2) + net((totalLocked * 40n) / 100n) - arbitrationFee + (arbitrationFee * 40n) / 100n);

            expect(await held(project)).to.equal(0n);
        });

        it("a ruling reaches only the shares that were disputed: the undisputed one is the contractor's in full", async function() {
            const project = await createERC20Project();
            const funding1 = ethers.parseEther("600"); // disputes
            const funding2 = ethers.parseEther("400"); // stays silent
            const arbitrationFee = (funding1 * ARBITRATION_FEE_BPS) / 10000n; // 6: on the disputed share only

            const backer1Before = await testToken.balanceOf(backer1.address);
            const backer2Before = await testToken.balanceOf(backer2.address);
            const contractorBefore = await testToken.balanceOf(contractor.address);
            const arbiterBefore = await testToken.balanceOf(arbiter.address);
            const treasuryBefore = await testToken.balanceOf(registry.address);

            await P.fund(project, backer1, funding1);
            await P.fund(project, backer2, funding2);
            await P.sign(project, contractor);

            await P.toDispute(project, contractor, [backer1]);
            expect(await project.totalDisputed()).to.equal(funding1);
            expect(await project.arbitrationFee()).to.equal(arbitrationFee);
            // The silent backer's share became the contractor's when the window closed
            expect(await project.availableToContractor()).to.equal(funding2);

            await ruleAndFinalize(project, 50);

            await project.connect(contractor).withdrawAsContractor();
            await project.connect(backer1).withdrawAsContributor();
            await project.connect(backer2).withdrawAsContributor();

            // One payout to the contractor: the undisputed 400 and half of the disputed 600
            const contractorShare = funding2 + (funding1 * 50n) / 100n;
            expect((await testToken.balanceOf(contractor.address)) - contractorBefore)
                .to.equal(net(contractorShare) - arbitrationFee + (arbitrationFee * 50n) / 100n);
            expect(backer1Before - (await testToken.balanceOf(backer1.address)))
                .to.equal(funding1 - (funding1 * 50n) / 100n + arbitrationFee - (arbitrationFee * 50n) / 100n);
            // The silent backer paid their share and no part of the arbiter fee
            expect(backer2Before - (await testToken.balanceOf(backer2.address))).to.equal(funding2);
            expect((await testToken.balanceOf(arbiter.address)) - arbiterBefore).to.equal(arbitrationFee - platformFee(arbitrationFee));
            expect((await testToken.balanceOf(registry.address)) - treasuryBefore)
                .to.equal(platformFee(contractorShare) + platformFee(arbitrationFee));

            expect(await held(project)).to.equal(0n);
        });
    });

    describe("DAO Overrule", function() {
        it("the DAO's percent, not the arbiter's, divides the shares and the fee after an overrule", async function() {
            const project = await createERC20Project();
            const fundingAmount = ethers.parseEther("1000");
            const totalLocked = fundingAmount;
            const arbitrationFee = (totalLocked * ARBITRATION_FEE_BPS) / 10000n;

            const contractorBefore = await testToken.balanceOf(contractor.address);
            const backer1Before = await testToken.balanceOf(backer1.address);
            const arbiterBefore = await testToken.balanceOf(arbiter.address);

            await P.fund(project, backer1, fundingAmount);
            await P.sign(project, contractor);
            await P.toDispute(project, contractor, [backer1]);

            // Arbiter rules 30%
            await project.connect(arbiter).arbitrate(30, "ruling_hash");

            // DAO overrules to 80%
            await project.connect(timelock).daoOverrule(80, "dao_ruling");
            expect(await project.stage()).to.equal(Stage.Closed);

            await project.connect(contractor).withdrawAsContractor();
            await project.connect(backer1).withdrawAsContributor();

            // Expected amounts based on the 80% ruling (DAO's decision)
            const contractorEntitlement = (totalLocked * 80n) / 100n;
            const platformFeeAmount = (contractorEntitlement * PLATFORM_FEE_BPS) / 10000n;
            const remainder = contractorEntitlement - platformFeeAmount;
            const authorFeeAmount = (remainder * AUTHOR_FEE_BPS) / 10000n;
            const contractorNet = remainder - authorFeeAmount;
            const contractorDepositBack = (arbitrationFee * 80n) / 100n;

            const backerRefund = (totalLocked * 20n) / 100n;
            const backerDepositBack = (arbitrationFee * 20n) / 100n;

            expect((await testToken.balanceOf(contractor.address)) - contractorBefore)
                .to.equal(contractorNet - arbitrationFee + contractorDepositBack);
            expect(backer1Before - (await testToken.balanceOf(backer1.address)))
                .to.equal(fundingAmount - backerRefund + arbitrationFee - backerDepositBack);
            // The arbiter ruled, so the arbiter is still paid
            expect((await testToken.balanceOf(arbiter.address)) - arbiterBefore)
                .to.equal(arbitrationFee - (arbitrationFee * PLATFORM_FEE_BPS) / 10000n);

            expect(await held(project)).to.equal(0n);
        });
    });

    describe("Native Project Scenarios", function() {
        it("a native project pays each party their part of a 70% ruling and holds nothing afterwards", async function() {
            const project = await createNativeProject();
            const fundingAmount = ethers.parseEther("10");
            const totalLocked = fundingAmount;
            const arbitrationFee = (totalLocked * ARBITRATION_FEE_BPS) / 10000n; // 0.1

            await P.fund(project, backer1, fundingAmount);
            expect(await P.gained(project, contractor, () => P.sign(project, contractor))).to.equal(0n);

            await P.toDispute(project, contractor, [backer1]);
            expect(await held(project)).to.equal(totalLocked + 2n * arbitrationFee);

            // The contractor's part of the deposit is sent when the ruling is finalized
            expect(await P.gained(project, contractor, () => ruleAndFinalize(project, 70), false))
                .to.equal((arbitrationFee * 70n) / 100n);

            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net((totalLocked * 70n) / 100n));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal((totalLocked * 30n) / 100n + (arbitrationFee * 30n) / 100n);

            // KEY ASSERTION: Zero balance (main invariant)
            expect(await ethers.provider.getBalance(await project.getAddress())).to.equal(0);
        });

        it("a native project nobody disputed holds nothing after the withdrawals", async function() {
            const project = await createNativeProject();
            const fundingAmount = ethers.parseEther("10");

            await P.fund(project, backer1, fundingAmount);
            expect(await P.gained(project, contractor, () => P.sign(project, contractor))).to.equal(0n);

            await P.release(project, contractor);
            expect(await project.stage()).to.equal(Stage.Closed);

            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(fundingAmount));
            // Backer withdraws (gets nothing on release)
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor())).to.equal(0n);

            // KEY ASSERTION: Zero balance
            expect(await ethers.provider.getBalance(await project.getAddress())).to.equal(0);
        });

        it("divisions that round leave rounding dust behind and never a debt", async function() {
            const project = await createNativeProject();
            // Amounts and a percent chosen so that every division of a share and of a deposit rounds
            const funding1 = ethers.parseEther("1.234567890123456789");
            const funding2 = ethers.parseEther("0.777777777777777777");
            const immediate1 = (funding1 * 1500n) / 10000n;
            const locked1 = funding1 - immediate1;
            const locked2 = funding2;
            const disputed = locked1 + locked2;
            const fee = deposit(locked1) + deposit(locked2);
            const percent = 37n;

            await P.fund(project, backer1, funding1, 1500);
            await P.fund(project, backer2, funding2);
            const treasuryBefore = await ethers.provider.getBalance(registry.address);
            expect(await P.gained(project, contractor, () => P.sign(project, contractor))).to.equal(advance(immediate1));

            await P.toDispute(project, contractor, [backer1, backer2]);
            expect(await project.arbitrationFee()).to.equal(fee);
            expect(await held(project)).to.equal(disputed + 2n * fee);

            await project.connect(arbiter).arbitrate(percent, "ruling_hash");
            await time.increaseTo((await project.appealEnds()) + 1n);
            // Finalized by a bystander, so neither balance below moves by gas
            const arbiterBefore = await ethers.provider.getBalance(arbiter.address);
            expect(await P.gained(project, contractor, () => project.connect(backer3).finalizeArbitration(), false))
                .to.equal(toContractor(fee, percent));
            expect((await ethers.provider.getBalance(arbiter.address)) - arbiterBefore).to.equal(fee - platformFee(fee));

            // Every withdrawal succeeds: the project holds at least what it owes
            expect(await P.gained(project, contractor, () => project.connect(contractor).withdrawAsContractor()))
                .to.equal(net(toContractor(disputed, percent)));
            expect(await P.gained(project, backer1, () => project.connect(backer1).withdrawAsContributor()))
                .to.equal(toBacker(locked1, percent) + toBacker(deposit(locked1), percent));
            expect(await P.gained(project, backer2, () => project.connect(backer2).withdrawAsContributor()))
                .to.equal(toBacker(locked2, percent) + toBacker(deposit(locked2), percent));
            // The treasury takes nothing on the immediate part paid at signing
            expect((await ethers.provider.getBalance(registry.address)) - treasuryBefore)
                .to.equal(platformFee(fee) + platformFee(toContractor(disputed, percent)));

            // What stays behind is what the divisions rounded away: a few wei
            const left = dust([locked1, locked2], percent);
            expect(left).to.be.gt(0n);
            expect(left).to.be.lt(6n);
            expect(await held(project)).to.equal(left);
        });
    });

    describe("Zero Balance Invariant (Original Tests)", function() {
        it("holds nothing after all withdrawals (single backer, 90% ruling, WITH immediate release)", async function() {
            const project = await createERC20Project();
            const fundingAmount = ethers.parseEther("1000");
            const immediateBps = 1000n;
            const totalLocked = fundingAmount - (fundingAmount * immediateBps) / 10000n;

            await P.fund(project, backer1, fundingAmount, immediateBps);
            await P.sign(project, contractor);
            await P.toDispute(project, contractor, [backer1]);
            await project.connect(arbiter).arbitrate(90, "ruling_hash");

            await time.increaseTo((await project.appealEnds()) + 1n);
            await project.connect(backer1).finalizeArbitration();

            await project.connect(contractor).withdrawAsContractor();
            await project.connect(backer1).withdrawAsContributor();

            expect(dust([totalLocked], 90n)).to.equal(0n);
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });

        it("holds nothing after all withdrawals (multiple backers, 60% ruling)", async function() {
            const project = await createERC20Project();
            const funding1 = ethers.parseEther("600");
            const funding2 = ethers.parseEther("400");

            await P.fund(project, backer1, funding1);
            await P.fund(project, backer2, funding2);
            await P.sign(project, contractor);
            await P.toDispute(project, contractor, [backer1, backer2]);
            await ruleAndFinalize(project, 60);

            await project.connect(contractor).withdrawAsContractor();
            await project.connect(backer1).withdrawAsContributor();
            await project.connect(backer2).withdrawAsContributor();

            expect(dust([funding1, funding2], 60n)).to.equal(0n);
            expect(await testToken.balanceOf(await project.getAddress())).to.equal(0);
        });
    });
});
