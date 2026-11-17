const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { passCoolingOff } = require("./helpers/coolingOff");
const { deployClone } = require("./helpers/clones");
const { createJurisdiction, REP } = require("./helpers/jurisdiction");
const P = require("./helpers/projects");
const { Stage, DURATION } = P;

// The Projects module's guards from the third review: each case was first reproduced against the code
// before its fix.
describe("Projects guards", function () {
    const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
    const E = (n) => ethers.parseEther(String(n));
    let deployer, timelock, author, backer, contractor, arbiter, x;
    let economy, registry, repToken, claim;

    beforeEach(async function () {
        [deployer, timelock, author, backer, contractor, arbiter, x] = await ethers.getSigners();
        registry = await deployClone("Registry", timelock.address, deployer.address);
        const nativeImpl = await (await ethers.getContractFactory("NativeProject")).deploy();
        const erc20Impl = await (await ethers.getContractFactory("ERC20Project")).deploy();
        economy = await deployClone("Economy", 500);
        await economy.setImplementations(await nativeImpl.getAddress(), await erc20Impl.getAddress());
        repToken = await deployClone("RepToken", "Jurisdiction", "JUR", await registry.getAddress(), timelock.address, [], []);
        await repToken.setAdmin(timelock.address);
        claim = await deployClone("EconomyRepClaim", await economy.getAddress(), await repToken.getAddress(), await registry.getAddress());
        await repToken.connect(timelock).setMinter(await claim.getAddress(), true);
        await economy.setMinCoolingOffPeriod(0);
        await economy.setCoolingOffPeriod(60);
        await economy.setDaoAddresses(timelock.address, await registry.getAddress(), deployer.address, await repToken.getAddress());
        await registry.connect(timelock).editRegistry(`jurisdiction.economy.parity.${NATIVE.toLowerCase()}`, E(1).toString());
    });

    const projectFrom = async (rc, kind = "NativeProject") =>
        ethers.getContractAt(kind, rc.logs.map((l) => { try { return economy.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "NewProject").args.contractAddress);
    const native = async (from = author, c = contractor.address, a = arbiter.address) =>
        projectFrom(await (await economy.connect(from).createProject("p", c, a, "t", "r", "d", DURATION)).wait());
    const erc20 = async (tok, c = contractor.address) =>
        projectFrom(await (await economy.connect(author).createERC20Project("e", c, arbiter.address, "t", "r", "d",
            await tok.getAddress(), DURATION)).wait(), "ERC20Project");
    async function signedNative(p, amount = E(10)) {
        await p.connect(backer).sendFunds({ value: amount });
        await P.sign(p, contractor);
    }
    const data = (p, fn, args = []) => p.interface.encodeFunctionData(fn, args);

    describe("payees that refuse payment", function () {
        it("an arbiter refusing payment can't freeze the ruling: its fee is owed to it instead", async function () {
            const party = await (await ethers.getContractFactory("RejectingParty")).deploy();
            const p = await native(author, contractor.address, await party.getAddress());
            await signedNative(p);
            await P.toDispute(p, contractor, [backer]);
            await party.exec(await p.getAddress(), data(p, "arbitrate", [100, "r"]));
            await party.setReject(true);
            await time.increaseTo((await p.appealEnds()) + 1n);
            await expect(p.finalizeArbitration()).to.emit(p, "PaymentOwed");
            expect(await p.stage()).to.equal(Stage.Closed);
            const owed = await p.owed(await party.getAddress());
            expect(owed).to.equal(E(0.5) * 9900n / 10000n); // the fee on 10 at 5%, less the 1% platform fee
            await p.connect(contractor).withdrawAsContractor();
            await party.setReject(false);
            await expect(party.exec(await p.getAddress(), data(p, "claimOwed")))
                .to.changeEtherBalance(party, owed);
        });

        it("an author refusing payment can't freeze the contractor's payout", async function () {
            const auth = await (await ethers.getContractFactory("RejectingParty")).deploy();
            const p = await projectFrom(await (await auth.exec(await economy.getAddress(), economy.interface.encodeFunctionData(
                "createProject", ["q", contractor.address, arbiter.address, "t", "r", "d", DURATION]))).wait());
            await signedNative(p);
            await P.release(p, contractor);
            await auth.setReject(true);
            await expect(p.connect(contractor).withdrawAsContractor()).to.emit(p, "PaymentOwed");
            expect(await p.owed(await auth.getAddress())).to.be.gt(0n);
            await expect(p.connect(x).claimOwed()).to.be.revertedWith("Nothing owed");
        });

        it("a contractor refusing payment can't freeze a ruling, a timeout or a veto: its deposit is owed to it", async function () {
            // Each of the three closes sends the contractor's deposit back; none may depend on it being accepted
            const closes = [
                async (p) => {
                    await p.connect(arbiter).arbitrate(100, "r");
                    await time.increaseTo((await p.appealEnds()) + 1n);
                    return p.finalizeArbitration();
                },
                async (p) => {
                    await time.increaseTo((await p.arbitrationDeadline()) + 1n);
                    return p.arbitrationPeriodExpired();
                },
                async (p) => p.connect(timelock).daoVeto(),
            ];
            for (const close of closes) {
                const party = await (await ethers.getContractFactory("RejectingParty")).deploy();
                const p = await native(author, await party.getAddress());
                await p.connect(backer).sendFunds({ value: E(10) });
                await passCoolingOff(p);
                const to = await p.getAddress();
                await party.exec(to, data(p, "signContract"));
                await party.exec(to, data(p, "declareDone"));
                await P.dispute(p, backer);
                await P.passReview(p);
                await party.exec(to, data(p, "contest"), { value: E(0.5) });
                await party.setReject(true);
                await expect(close(p)).to.emit(p, "PaymentOwed").withArgs(await party.getAddress(), E(0.5));
                expect(await p.stage()).to.equal(Stage.Closed);
                await party.setReject(false);
                await expect(party.exec(to, data(p, "claimOwed"))).to.changeEtherBalance(party, E(0.5));
            }
        });
    });

    describe("a treasury that can't be paid", function () {
        // Every payout pays the treasury first. A treasury the token refuses to pay (a blocklisted
        // address) or that rejects native currency must not hold the parties' money: its fees are owed
        // to it, and anyone can send them once it can be paid.
        async function ruled(p, token) {
            await P.fund(p, backer, E(100));
            await P.sign(p, contractor);
            await P.toDispute(p, contractor, [backer]);
            await p.connect(arbiter).arbitrate(50, "ruling");
            await time.increaseTo((await p.appealEnds()) + 1n);
        }

        it("ERC20: the ruling, the payouts and the refunds go through, and the fees wait for the treasury", async function () {
            const tok = await (await ethers.getContractFactory("BlocklistToken")).deploy();
            const p = await erc20(tok);
            const treasury = await registry.getAddress();
            for (const s of [backer, contractor]) await tok.mint(s.address, E(200));
            await ruled(p, tok);
            await tok.setBlocked(treasury, true);

            await expect(p.finalizeArbitration()).to.emit(p, "PaymentOwed").withArgs(treasury, E(5) / 100n);
            await p.connect(contractor).withdrawAsContractor();
            await p.connect(backer).withdrawAsContributor();
            // The backer: half the share and half the deposit; the arbiter: the fee less the platform fee
            expect(await tok.balanceOf(backer.address)).to.equal(E(200) - E(100) - E(5) + E(50) + E(2.5));
            expect(await tok.balanceOf(arbiter.address)).to.equal(E(5) * 99n / 100n);
            const owed = E(5) / 100n + E(50) / 100n; // the platform fee on the arbiter's fee and on the contractor's 50
            expect(await p.owed(treasury)).to.equal(owed);
            expect(await p.escrowed()).to.equal(owed);

            await expect(p.payOwed(treasury)).to.be.reverted; // still blocked: it stays owed
            await tok.setBlocked(treasury, false);
            await expect(p.connect(x).payOwed(treasury)).to.emit(p, "OwedClaimed").withArgs(treasury, owed);
            expect(await tok.balanceOf(treasury)).to.equal(owed);
            expect(await p.escrowed()).to.equal(0n);
        });

        it("native: the same, and a veto goes through too", async function () {
            const treasury = await (await ethers.getContractFactory("RejectingParty")).deploy();
            const f = await P.economyFixture({ registry: await treasury.getAddress() });
            const p = await P.createProject(f.economy, { author, contractor, arbiter });
            await P.fund(p, backer, E(100));
            await P.sign(p, contractor);
            await treasury.setReject(true);
            await expect(p.connect(f.timelock).daoVeto()).to.emit(p, "PaymentOwed").withArgs(await treasury.getAddress(), E(1));
            expect(await p.stage()).to.equal(Stage.Closed);
            await expect(p.connect(backer).withdrawAsContributor()).to.changeEtherBalance(backer, E(99));
            await treasury.setReject(false);
            await expect(p.connect(x).payOwed(await treasury.getAddress())).to.changeEtherBalance(treasury, E(1));
            await expect(p.payOwed(await treasury.getAddress())).to.be.revertedWith("Nothing owed");
        });

        it("an Economy can't be handed to a DAO without a treasury", async function () {
            const econ = await deployClone("Economy", 500);
            await expect(econ.setDaoAddresses(timelock.address, ethers.ZeroAddress, deployer.address, await repToken.getAddress()))
                .to.be.revertedWith("Invalid registry");
        });
    });

    describe("ERC20 projects", function () {
        it("a backer can't withdraw from the token's hook before their funding has arrived", async function () {
            const tok = await (await ethers.getContractFactory("HookToken")).deploy();
            const party = await (await ethers.getContractFactory("ReentrantParty")).deploy();
            const p = await erc20(tok);
            const addr = await p.getAddress();
            await tok.mint(backer.address, E(100));
            await tok.connect(backer).approve(addr, E(100));
            await p.connect(backer).sendFunds(E(100));
            await tok.mint(await party.getAddress(), E(100));
            // Credited before its tokens move, the party asks for them back from inside its own transfer:
            // the project would pay it with the other backer's tokens, and the amount check refuses
            await party.arm(addr, await tok.getAddress(), data(p, "withdrawAsContributor"));
            await expect(party.exec(data(p, "sendFunds", [E(100)]))).to.be.reverted;
            expect(await tok.balanceOf(addr)).to.equal(E(100));
            expect(await p.escrowed()).to.equal(E(100));
        });

        // An ERC20 project of 100, signed and declared done. A party passed in (a contract) takes the
        // place of the backer or of the contractor.
        async function declared(tok, backerParty, contractorParty) {
            const p = await erc20(tok, contractorParty ? await contractorParty.getAddress() : contractor.address);
            const funder = backerParty ? await backerParty.getAddress() : backer.address;
            await tok.mint(funder, E(200));
            if (backerParty) {
                await backerParty.arm(await p.getAddress(), await tok.getAddress(), "0x");
                await backerParty.exec(data(p, "sendFunds", [E(100)]));
            } else {
                await tok.connect(backer).approve(await p.getAddress(), E(200));
                await p.connect(backer).sendFunds(E(100));
            }
            await passCoolingOff(p);
            if (contractorParty) {
                await tok.mint(await contractorParty.getAddress(), E(200));
                await contractorParty.arm(await p.getAddress(), await tok.getAddress(), "0x");
                await contractorParty.exec(data(p, "signContract"));
                await contractorParty.exec(data(p, "declareDone"));
            } else {
                await p.connect(contractor).signContract();
                await p.connect(contractor).declareDone();
            }
            return p;
        }

        it("a token that calls back (ERC777 hooks) can't dispute a share twice", async function () {
            const tok = await (await ethers.getContractFactory("HookToken")).deploy();
            const party = await (await ethers.getContractFactory("ReentrantParty")).deploy();
            const p = await declared(tok, party, null);
            // The backer's own deposit transfer calls dispute again: the nested call finds the share disputed
            await party.arm(await p.getAddress(), await tok.getAddress(), data(p, "dispute"));
            await expect(party.exec(data(p, "dispute"))).to.be.revertedWith("Share already disputed");
            expect(await p.totalDisputed()).to.equal(0n);
            expect(await p.arbitrationFee()).to.equal(0n);
        });

        it("a token that calls back can't contest twice", async function () {
            const tok = await (await ethers.getContractFactory("HookToken")).deploy();
            const party = await (await ethers.getContractFactory("ReentrantParty")).deploy();
            const p = await declared(tok, null, party);
            await p.connect(backer).dispute();
            await P.passReview(p);
            // The contractor's own deposit transfer calls contest again: the nested call finds the dispute started
            await party.arm(await p.getAddress(), await tok.getAddress(), data(p, "contest"));
            await expect(party.exec(data(p, "contest"))).to.be.revertedWith("The dispute window is still open");
            expect(await p.stage()).to.equal(Stage.Review);
            expect(await p.contractorDeposit()).to.equal(0n);
        });

        it("a token that charges a fee on transfer is refused", async function () {
            const tok = await (await ethers.getContractFactory("FeeOnTransferToken")).deploy();
            const p = await erc20(tok);
            await tok.mint(backer.address, E(100));
            await tok.connect(backer).approve(await p.getAddress(), E(100));
            await expect(p.connect(backer).sendFunds(E(100))).to.be.revertedWith("Tokens that charge a fee on transfer are not supported");
        });

        it("with a 0% arbiter fee, a token that refuses zero transfers still disputes, contests and settles", async function () {
            await economy.connect(timelock).setArbitrationFee(0);
            const tok = await (await ethers.getContractFactory("ZeroRevertToken")).deploy();
            const p = await erc20(tok);
            await tok.mint(backer.address, E(100));
            await tok.connect(backer).approve(await p.getAddress(), E(100));
            await p.connect(backer).sendFunds(E(100));
            await P.sign(p, contractor);
            await p.connect(contractor).declareDone();
            await p.connect(backer).dispute();    // a deposit of zero: nothing is transferred
            await P.passReview(p);
            await p.connect(contractor).contest(); // nor here
            await time.increase(Number((await p.terms()).appealPeriod) + 1);
            await p.connect(timelock).daoOverrule(50, "half"); // silent arbiter: its (zero) fee goes nowhere
            expect(await p.stage()).to.equal(Stage.Closed);
            await p.connect(backer).withdrawAsContributor();
            expect(await tok.balanceOf(backer.address)).to.equal(E(50));
            await p.connect(contractor).withdrawAsContractor();
            expect(await p.escrowed()).to.equal(0n);
        });

        it("an ERC20 project takes no native currency with a dispute or a contest", async function () {
            const tok = await (await ethers.getContractFactory("HookToken")).deploy();
            const p = await declared(tok, null, null);
            await expect(p.connect(backer).dispute({ value: 1n })).to.be.revertedWith("This project is paid in its token");
            await p.connect(backer).dispute();
            await P.passReview(p);
            await tok.mint(contractor.address, E(10));
            await tok.connect(contractor).approve(await p.getAddress(), E(10));
            await expect(p.connect(contractor).contest({ value: 1n })).to.be.revertedWith("This project is paid in its token");
        });
    });

    describe("settings and implementations", function () {
        it("period settings are bounded, so a timestamp plus a period can't overflow", async function () {
            const MAX = await economy.MAX_PERIOD();
            expect(MAX).to.equal(365n * 86400n);
            for (const f of ["setArbitrationTimeout", "setAppealPeriod", "setCoolingOffPeriod"]) {
                await expect(economy.connect(timelock)[f](MAX + 1n)).to.be.revertedWith("Period too long");
                await economy.connect(timelock)[f](MAX);
            }
            for (const f of ["setDisputeWindow", "setContestWindow"]) {
                await expect(economy.connect(timelock)[f](MAX + 1n)).to.be.revertedWith("Period out of range");
                await economy.connect(timelock)[f](MAX);
            }
            // A project's own duration has only the technical limit
            const p = await projectFrom(await (await economy.connect(author).createProject("o", ethers.ZeroAddress,
                ethers.ZeroAddress, "t", "r", "d", 0)).wait());
            const limit = await p.MAX_DURATION();
            expect(limit).to.equal(100n * 365n * 86400n);
            await expect(p.connect(author).setParties(contractor.address, arbiter.address, "t", limit + 1n))
                .to.be.revertedWith("The project needs a duration");
            await p.connect(author).setParties(contractor.address, arbiter.address, "t", limit);
            await p.connect(backer).sendFunds({ value: E(1) });
            await P.sign(p, contractor);
            expect(await p.deadline()).to.equal(BigInt(await time.latest()) + limit);
        });

        it("the project implementations can't be initialized", async function () {
            for (const kind of ["NativeProject", "ERC20Project"]) {
                const impl = await (await ethers.getContractFactory(kind)).deploy();
                const args = kind === "NativeProject"
                    ? [x.address, "x", x.address, ethers.ZeroAddress, ethers.ZeroAddress, "", "", 0]
                    : [x.address, x.address, "x", x.address, ethers.ZeroAddress, ethers.ZeroAddress, "", "", 0];
                await expect(impl.initialize(...args)).to.be.revertedWithCustomError(impl, "InvalidInitialization");
            }
        });

        it("a call to a function the Economy doesn't have reverts; a plain transfer is still taken", async function () {
            // A proposal with a misspelled setter must fail, not pass and change nothing
            const misspelled = ethers.id("setPlatformFees(uint256)").slice(0, 10) + "00".repeat(32);
            await expect(timelock.sendTransaction({ to: await economy.getAddress(), data: misspelled })).to.be.reverted;
            // A project-only call aimed at the Economy
            const p = await native();
            await expect(timelock.sendTransaction({ to: await economy.getAddress(), data: data(p, "daoVeto") })).to.be.reverted;
            await expect(timelock.sendTransaction({ to: await economy.getAddress(), value: 1n }))
                .to.emit(economy, "InboundValue");
        });

        it("a project created with one party named lists nobody yet, and each party once when both are named", async function () {
            const p = await projectFrom(await (await economy.connect(author).createProject("o", contractor.address,
                ethers.ZeroAddress, "t", "r", "d", 0)).wait());
            expect(await p.stage()).to.equal(Stage.Open);
            expect(await p.contractor()).to.equal(ethers.ZeroAddress);
            expect((await economy.getUser(contractor.address)).projectsAsContractor.length).to.equal(0);
            await p.connect(author).setParties(contractor.address, arbiter.address, "t", DURATION);
            expect((await economy.getUser(contractor.address)).projectsAsContractor).to.deep.equal([await p.getAddress()]);
            expect((await economy.getUser(arbiter.address)).projectsAsArbiter).to.deep.equal([await p.getAddress()]);
            expect((await economy.getUser(author.address)).projectsAsAuthor).to.deep.equal([await p.getAddress()]);
        });

        it("a backer who withdraws everything and funds again is listed once", async function () {
            const p = await native();
            await p.connect(backer).sendFunds({ value: E(1) });
            await p.connect(backer).withdrawAsContributor();
            await p.connect(backer).sendFunds({ value: E(2) });
            expect(await p.backers(0)).to.equal(backer.address);
            await expect(p.backers(1)).to.be.reverted;
            expect((await p.contributions(backer.address)).total).to.equal(E(2));
        });

        it("native funding of zero is refused", async function () {
            const p = await native();
            await expect(p.connect(backer).sendFunds({ value: 0 })).to.be.revertedWith("Amount must be greater than zero.");
        });

        it("a project takes its DAO from the Economy that created it", async function () {
            const p = await native();
            expect(await p.daoTimelock()).to.equal(timelock.address);
            expect(await p.daoGovernor()).to.equal(deployer.address);
        });
    });

    describe("disputes", function () {
        it("the arbiter rules within the arbitration timeout, and the timeout close starts strictly after it", async function () {
            const p = await native();
            await signedNative(p);
            await P.toDispute(p, contractor, [backer]);
            const deadline = await p.arbitrationDeadline();
            await time.setNextBlockTimestamp(deadline);
            await expect(p.arbitrationPeriodExpired()).to.be.revertedWith("Arbitration period has not expired yet");
            await expect(p.connect(arbiter).arbitrate(100, "late")).to.be.revertedWith("The arbitration period has ended");
            await p.arbitrationPeriodExpired();
            expect(await p.spentBy(backer.address)).to.equal(0n);
        });
    });

    describe("the REP claim", function () {
        async function released(p) {
            await signedNative(p);
            await P.release(p, contractor);
        }

        it("costs the same however many projects name the claimant as contractor or arbiter", async function () {
            await released(await native());
            const g0 = await claim.connect(backer).claim.estimateGas();
            for (let i = 0; i < 40; i++) {
                await economy.connect(author).createProject("f", backer.address, backer.address, "", "", "", DURATION);
            }
            const g1 = await claim.connect(backer).claim.estimateGas();
            expect(g1 - g0).to.be.lt(2000n);
        });

        it("a backer's spending counts once the dispute window has closed, before anyone touches the project", async function () {
            const p = await native();
            await signedNative(p);
            await p.connect(contractor).declareDone();
            expect(await claim.claimable(backer.address)).to.equal(0n);
            await P.passReview(p);
            expect(await p.reviewSettled()).to.equal(false);
            expect(await claim.claimable(backer.address)).to.equal(E(10));
        });

        it("a payout too small for a whole unit of fee still pays one: the platform fee rounds up", async function () {
            // Stands for a token with few decimals: the parity scales its units up to 18-decimal REP
            await registry.connect(timelock).editRegistry(`jurisdiction.economy.parity.${NATIVE.toLowerCase()}`, (10n ** 34n).toString());
            const p = await native(x, x.address, x.address);
            await p.connect(x).sendFunds({ value: 99n });
            await P.sign(p, x);
            await P.release(p, x);
            await expect(p.connect(x).withdrawAsContractor()).to.changeEtherBalance(registry, 1n);
            await claim.connect(x).claim();
            expect(await repToken.balanceOf(x.address)).to.equal((99n + 98n) * 10n ** 16n); // 99 spent, 98 earned
        });

        it("a member who backed more projects than one claim can read claims them in ranges", async function () {
            const projects = [];
            for (let i = 0; i < 5; i++) {
                const p = await native();
                await p.connect(backer).sendFunds({ value: E(i + 1) }); // 1, 2, 3, 4, 5
                projects.push(p);
            }
            await passCoolingOff(projects[4]);
            for (const p of projects) {
                await p.connect(contractor).signContract();
                await p.connect(contractor).declareDone();
            }
            await P.passReview(projects[4]);
            expect(await economy.backedCount(backer.address)).to.equal(5n);
            expect(await claim.claimable(backer.address)).to.equal(E(15));
            expect(await claim.claimableRange(backer.address, 0, 2)).to.equal(E(3));
            expect(await claim.claimableRange(backer.address, 3, 100)).to.equal(E(9)); // a range past the end stops at it
            expect(await claim.claimableRange(backer.address, 7, 2)).to.equal(0n);

            await claim.connect(backer).claimRange(0, 2);
            expect(await repToken.balanceOf(backer.address)).to.equal(E(3));
            await claim.connect(backer).claimRange(1, 3); // overlaps: the second project isn't counted twice
            expect(await repToken.balanceOf(backer.address)).to.equal(E(3) + E(7));
            await claim.connect(backer).claim();           // the rest
            expect(await repToken.balanceOf(backer.address)).to.equal(E(15));
            await claim.connect(backer).claim();
            await claim.connect(backer).claimRange(0, 5);
            expect(await repToken.balanceOf(backer.address)).to.equal(E(15));
            expect(await claim.claimedOnProject(backer.address, await projects[2].getAddress())).to.equal(E(3));
            expect(await claim.claimedSpendings(backer.address, NATIVE)).to.equal(E(15));
            // Earnings are counted with every claim, whatever the range
            await projects[0].connect(contractor).withdrawAsContractor();
            await claim.connect(contractor).claimRange(0, 0);
            expect(await repToken.balanceOf(contractor.address)).to.equal(E(1) * 99n / 100n * 99n / 100n);
        });

        it("claiming while the rate is 0 mints nothing and loses nothing", async function () {
            await released(await native());
            await registry.connect(timelock).editRegistry("jurisdiction.economy.rep_rate_bps", "0");
            expect(await claim.connect(backer).claim.staticCall()).to.equal(0n);
            await claim.connect(backer).claim();
            await registry.connect(timelock).editRegistry("jurisdiction.economy.rep_rate_bps", "");
            expect(await claim.claimable(backer.address)).to.equal(E(10));
            await claim.connect(backer).claim();
            expect(await repToken.balanceOf(backer.address)).to.equal(E(10));
        });

        it("a malformed parity skips that token without losing it; a malformed rate pauses the claim", async function () {
            await released(await native());
            const key = `jurisdiction.economy.parity.${NATIVE.toLowerCase()}`;
            await registry.connect(timelock).editRegistry(key, "1e18");
            await claim.connect(backer).claim();
            expect(await repToken.balanceOf(backer.address)).to.equal(0n);
            await registry.connect(timelock).editRegistry(key, E(1).toString());
            await claim.connect(backer).claim();
            expect(await repToken.balanceOf(backer.address)).to.equal(E(10));

            await registry.connect(timelock).editRegistry("jurisdiction.economy.rep_rate_bps", "ten");
            expect(await claim.claimable(x.address)).to.equal(0n);
            expect(await claim.connect(x).claim.staticCall()).to.equal(0n);
        });
    });
});

// The same guards where a real governor is needed (a 60/40 DAO)
describe("Projects guards with a DAO", function () {
    const E = (n) => ethers.parseEther(String(n));
    let a, b, c, d;

    before(async function () {
        [, a, b, c, d] = await ethers.getSigners();
    });

    async function dao() {
        const j = await createJurisdiction(a, {
            members: [a.address, b.address], amounts: [REP(600), REP(400)], votingPeriod: 60, modules: ["economy"],
        });
        for (const m of [a, b]) await j.rep.connect(m).delegate(m.address);
        await time.increase(1);
        return j;
    }
    // c is the author and the arbiter, d the contractor
    const project = (j) => P.createProject(j.economy, { author: c, contractor: d, arbiter: c });

    it("a hold on the timeout close doesn't let a silent arbiter rule late", async function () {
        const j = await dao();
        const p = await project(j);
        await p.connect(b).sendFunds({ value: E(10) });
        await P.sign(p, d);
        await P.toDispute(p, d, [b]);
        const overrule = [[await p.getAddress()], [0n], [p.interface.encodeFunctionData("daoOverrule", [0, "x"])]];
        await time.increaseTo((await p.arbitrationDeadline()) - 30n);
        const rc = await (await j.dao.connect(a).propose(...overrule, "hold")).wait();
        await p.registerDaoProposal(...overrule, ethers.id("hold"));
        await time.increaseTo((await p.arbitrationDeadline()) + 1n);
        await expect(p.connect(c).arbitrate(100, "late")).to.be.revertedWith("The arbitration period has ended");
        expect(rc.status).to.equal(1);
    });

    it("a batched veto still lands on the projects that are open when one has closed", async function () {
        const j = await dao();
        const ps = [];
        for (let i = 0; i < 2; i++) {
            const p = await project(j);
            await p.connect(b).sendFunds({ value: E(1) });
            ps.push(p);
        }
        for (const p of ps) await P.sign(p, d);
        const veto = [[await ps[0].getAddress(), await ps[1].getAddress()], [0n, 0n],
            [ps[0].interface.encodeFunctionData("daoVeto"), ps[1].interface.encodeFunctionData("daoVeto")]];
        const rc = await (await j.dao.connect(a).propose(...veto, "veto both")).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        await time.increase(1);
        await j.dao.connect(b).castVote(id, 0);
        await j.dao.connect(a).castVote(id, 1);
        await ps[0].connect(d).reimburse();
        await j.dao.queue(...veto, ethers.id("veto both"));
        await j.dao.execute(...veto, ethers.id("veto both"));
        expect(await ps[1].stage()).to.equal(Stage.Closed);
        expect(await ps[1].vetoFeeBps()).to.equal(250n);
    });
});
