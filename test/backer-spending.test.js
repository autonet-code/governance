const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployClone } = require("./helpers/clones");
const P = require("./helpers/projects");

// Backers' spending is read from closed projects, so REP accrues without a withdrawal.
describe("Backer spending", function () {
    const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
    let deployer, timelock, author, backer, contractor, arbiter;
    let economy, registry, repToken, claim;

    const createProject = () => P.createProject(economy, { name: "p", author, contractor, arbiter });

    async function spentNative(user) {
        const profile = await economy.getUser(user);
        const i = profile.spentTokens.findIndex(t => t.toLowerCase() === NATIVE.toLowerCase());
        return i < 0 ? 0n : profile.spentAmounts[i];
    }

    beforeEach(async function () {
        [deployer, timelock, author, backer, contractor, arbiter] = await ethers.getSigners();
        registry = await deployClone("Registry", timelock.address, deployer.address);
        const nativeImpl = await (await ethers.getContractFactory("NativeProject")).deploy();
        const erc20Impl = await (await ethers.getContractFactory("ERC20Project")).deploy();
        economy = await deployClone("Economy", 500);
        await economy.setImplementations(await nativeImpl.getAddress(), await erc20Impl.getAddress());
        repToken = await deployClone("RepToken", 
            "Jurisdiction", "JUR", await registry.getAddress(), timelock.address, [], []);
        await repToken.setAdmin(timelock.address);
        claim = await deployClone("EconomyRepClaim", 
            await economy.getAddress(), await repToken.getAddress(), await registry.getAddress());
        await repToken.connect(timelock).setMinter(await claim.getAddress(), true);
        await economy.setMinCoolingOffPeriod(0); // instant signing in this fixture
        await economy.setCoolingOffPeriod(0);
        await economy.setDaoAddresses(timelock.address, await registry.getAddress(), deployer.address, await repToken.getAddress());
        await registry.connect(timelock).editRegistry(`jurisdiction.economy.parity.${NATIVE.toLowerCase()}`, ethers.parseEther("1").toString());
    });

    it("credits spending once the project closes, without the backer withdrawing", async function () {
        const project = await createProject();
        const amount = ethers.parseEther("10");
        await project.connect(backer).sendFundsWithImmediate(2000, { value: amount });
        expect(await spentNative(backer.address)).to.equal(0n);

        await P.sign(project, contractor);
        expect(await spentNative(backer.address)).to.equal(0n); // not closed yet

        await project.connect(contractor).declareDone();
        expect(await spentNative(backer.address)).to.equal(0n); // the backer can still dispute their share

        // Nobody disputed: the window's close gives the contractor the locked 8. The 2 advanced at
        // signing earn no reputation, so they are not spending
        await P.passReview(project);
        await project.connect(contractor).closeReview();
        expect(await project.stage()).to.equal(P.Stage.Closed);
        const locked = amount * 8000n / 10000n;
        expect(await spentNative(backer.address)).to.equal(locked);

        await claim.connect(backer).claim();
        expect(await repToken.balanceOf(backer.address)).to.equal(locked);
    });

    it("does not double count when the backer also withdraws", async function () {
        const project = await createProject();
        await project.connect(backer).sendFunds({ value: ethers.parseEther("10") });
        await P.sign(project, contractor);
        await project.connect(contractor).reimburse(); // full refund: nothing spent

        expect(await spentNative(backer.address)).to.equal(0n);
        await project.connect(backer).withdrawAsContributor();
        expect(await spentNative(backer.address)).to.equal(0n);
        await expect(project.connect(backer).withdrawAsContributor()).to.be.revertedWith("Already withdrawn.");
    });

    it("counts nothing when the contractor reimburses, the immediate portion included", async function () {
        const project = await createProject();
        await project.connect(backer).sendFundsWithImmediate(2000, { value: ethers.parseEther("10") });
        await P.sign(project, contractor);
        await project.connect(contractor).reimburse();

        expect(await spentNative(backer.address)).to.equal(0n);
        const before = await ethers.provider.getBalance(backer.address);
        const tx = await project.connect(backer).withdrawAsContributor();
        const r = await tx.wait();
        const after = await ethers.provider.getBalance(backer.address);
        expect(after - before + r.gasUsed * r.gasPrice).to.equal(ethers.parseEther("8"));
        expect(await spentNative(backer.address)).to.equal(0n); // the 2 advanced are gone, and earn no reputation
    });

    it("refunds the immediate portion when the DAO vetoes before signing", async function () {
        const project = await createProject();
        const amount = ethers.parseEther("10");
        await project.connect(backer).sendFundsWithImmediate(2000, { value: amount });
        const treasury = await ethers.provider.getBalance(await registry.getAddress());
        await project.connect(timelock).daoVeto();

        // The platform fee on the refund goes to the treasury: 1%, the Economy's default, fixed for
        // this project when its parties were named
        const fee = amount * 100n / 10000n;
        expect((await project.terms()).platformFeeBps).to.equal(100n);
        expect(await ethers.provider.getBalance(await registry.getAddress()) - treasury).to.equal(fee);
        expect(await spentNative(backer.address)).to.equal(fee);
        const before = await ethers.provider.getBalance(backer.address);
        const r = await (await project.connect(backer).withdrawAsContributor()).wait();
        const after = await ethers.provider.getBalance(backer.address);
        expect(after - before + r.gasUsed * r.gasPrice).to.equal(amount - fee);
        expect(await ethers.provider.getBalance(await project.getAddress())).to.equal(0n);
    });

    it("lists each backed project once even if the backer re-funds after withdrawing", async function () {
        const project = await createProject();
        await project.connect(backer).sendFunds({ value: ethers.parseEther("1") });
        await project.connect(backer).withdrawAsContributor();
        await project.connect(backer).sendFunds({ value: ethers.parseEther("1") });
        expect(await economy.projectsAsBacker(backer.address, 0)).to.equal(await project.getAddress());
        await expect(economy.projectsAsBacker(backer.address, 1)).to.be.reverted;
    });
});
// backer-spending.test.js
