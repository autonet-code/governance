const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("./helpers/projects");
const { Stage, DAY } = P;

const E = (n) => ethers.parseEther(String(n));

// The sequence of a project after signing: the contractor declares the work done, each backer may
// dispute their own share, undisputed shares are paid when the window closes, the contractor contests
// or concedes, and one ruling covers every disputed share with the arbiter fee divided the way the
// ruling divides the shares. The same rules for a native and an ERC20 project.
for (const kind of ["native", "ERC20"]) {
    describe(`Project sequence (${kind})`, function () {
        let f, economy, token, timelock, registry, author, contractor, arbiter, b1, b2, b3, outsider;
        const FEE = 500n, PLATFORM = 100n, AUTHOR = 100n;
        const platformFee = (x) => (x * PLATFORM + 9999n) / 10000n; // rounds up
        const authorFee = (x) => (x - platformFee(x)) * AUTHOR / 10000n;
        // What the contractor receives of a payout of x
        const net = (x) => x - platformFee(x) - authorFee(x);
        const deposit = (x) => x * FEE / 10000n;

        beforeEach(async function () {
            f = await P.economyFixture();
            ({ economy, timelock, registry } = f);
            [, , , , author, contractor, arbiter, b1, b2, b3, outsider] = await ethers.getSigners();
            token = kind === "ERC20" ? f.token : null;
            if (token) for (const s of [author, contractor, b1, b2, b3, outsider]) await token.transfer(s.address, E(10000));
        });

        const create = (o = {}) => P.createProject(economy, { author, contractor, arbiter, token, ...o });
        // Signed, with b1: 60, b2: 30 and b3: 10 locked
        async function signed(o = {}) {
            const p = await create(o);
            await P.fund(p, b1, E(60));
            await P.fund(p, b2, E(30));
            await P.fund(p, b3, E(10));
            await P.sign(p, contractor);
            return p;
        }
        const held = async (p) => P.balanceOf(p, await p.getAddress());

        describe("Signing and declaring", function () {
            it("the contractor signs without putting anything down", async function () {
                const p = await create();
                await P.fund(p, b1, E(60));
                expect(await P.gained(p, contractor, () => P.sign(p, contractor))).to.equal(0n);
                expect(await p.stage()).to.equal(Stage.Ongoing);
                expect(await held(p)).to.equal(E(60));
            });

            it("only the contractor declares the work done, and only while the project is ongoing", async function () {
                const p = await signed();
                await expect(p.connect(b1).declareDone()).to.be.revertedWith("Only the contractor can declare the work done");
                await expect(p.connect(contractor).declareDone()).to.emit(p, "WorkDeclared");
                expect(await p.stage()).to.equal(Stage.Review);
                expect(await p.reviewEnds()).to.equal(BigInt(await time.latest()) + 7n * BigInt(DAY));
                await expect(p.connect(contractor).declareDone()).to.be.revertedWith("The project must be ongoing");
            });

            it("the release vote and the contractor's own dispute are gone", async function () {
                const p = await signed();
                for (const fn of ["voteToReleasePayment", "voteToDispute", "disputeAsContractor", "reclaimArbitrationStake"]) {
                    expect(p.interface.getFunction(fn)).to.equal(null);
                }
            });

            it("the contractor can still give the work up while it is ongoing: backers take everything back", async function () {
                const p = await signed();
                await p.connect(contractor).reimburse();
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(E(60));
                expect(await p.spentBy(b1.address)).to.equal(0n);
            });
        });

        describe("Maximum duration", function () {
            it("naming the parties needs a duration, at creation or later", async function () {
                await expect(create({ duration: 0 })).to.be.revertedWith("The project needs a duration");
                const open = await P.createProject(economy, { author, token, duration: 0 });
                expect(await open.stage()).to.equal(Stage.Open);
                await expect(open.connect(author).setParties(contractor.address, arbiter.address, "t", 0))
                    .to.be.revertedWith("The project needs a duration");
                await expect(open.connect(author).setParties(contractor.address, arbiter.address, "t", 101 * 365 * DAY))
                    .to.be.revertedWith("The project needs a duration");
                await open.connect(author).setParties(contractor.address, arbiter.address, "t", 5 * DAY);
                expect((await open.terms()).duration).to.equal(5n * BigInt(DAY));
            });

            it("the duration runs from signing", async function () {
                const p = await create({ duration: 5 * DAY });
                await P.fund(p, b1, E(60));
                await time.increase(20 * DAY); // waiting to sign costs the contractor none of it
                await P.sign(p, contractor);
                expect(await p.deadline()).to.equal(BigInt(await time.latest()) + 5n * BigInt(DAY));
            });

            it("a contractor who declares nothing before it ends is paid nothing: backers take their money back", async function () {
                const p = await signed({ duration: 5 * DAY });
                await expect(p.closeExpired()).to.be.revertedWith("The project's duration has not ended");
                await time.increaseTo((await p.deadline()) - 1n); // the next transaction lands on the deadline itself
                await expect(p.closeExpired()).to.be.revertedWith("The project's duration has not ended");
                await P.after(await p.deadline());
                await expect(p.connect(contractor).declareDone()).to.be.revertedWith("The project's duration has ended");
                await expect(p.connect(outsider).closeExpired()).to.emit(p, "DurationExpired").withArgs(contractor.address);
                expect(await p.stage()).to.equal(Stage.Closed);
                for (const [b, v] of [[b1, 60], [b2, 30], [b3, 10]]) {
                    expect(await P.gained(p, b, () => p.connect(b).withdrawAsContributor())).to.equal(E(v));
                }
                await expect(p.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
                expect(await held(p)).to.equal(0n);
            });

            it("declaring at the last moment still opens the full dispute window", async function () {
                const p = await signed({ duration: 5 * DAY });
                await time.setNextBlockTimestamp(await p.deadline());
                await p.connect(contractor).declareDone();
                await expect(p.closeExpired()).to.be.revertedWith("The project must be ongoing");
                expect(await p.reviewEnds()).to.equal((await p.deadline()) + 7n * BigInt(DAY));
            });
        });

        describe("The dispute window", function () {
            it("nobody disputes: every locked share is the contractor's when the window closes, not before", async function () {
                const p = await signed();
                await p.connect(contractor).declareDone();
                await expect(p.closeReview()).to.be.revertedWith("The dispute window is still open");
                await expect(p.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
                await time.increaseTo((await p.reviewEnds()) - 1n); // the next transaction lands on the window's last moment
                await expect(p.closeReview()).to.be.revertedWith("The dispute window is still open");
                await P.after(await p.reviewEnds());
                await expect(p.connect(outsider).closeReview()).to.emit(p, "UndisputedReleased").withArgs(E(100));
                expect(await p.stage()).to.equal(Stage.Closed);
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(100)));
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(0n);
                expect(await p.spentBy(b1.address)).to.equal(E(60));
                expect(await held(p)).to.equal(0n);
            });

            it("the contractor's withdrawal closes the window by itself once it has passed", async function () {
                const p = await signed();
                await p.connect(contractor).declareDone();
                await P.passReview(p);
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(100)));
                expect(await p.stage()).to.equal(Stage.Closed);
            });

            it("a backer disputes their own share by depositing the arbiter fee for it", async function () {
                const p = await signed();
                await p.connect(contractor).declareDone();
                const before = await held(p);
                await expect(P.dispute(p, b2)).to.emit(p, "ShareDisputed").withArgs(b2.address, E(30), deposit(E(30)));
                expect(await p.disputing(b2.address)).to.equal(true);
                expect(await p.depositOf(b2.address)).to.equal(deposit(E(30)));
                expect(await p.totalDisputed()).to.equal(E(30));
                expect(await p.arbitrationFee()).to.equal(deposit(E(30)));
                expect(await held(p)).to.equal(before + deposit(E(30)));
                await expect(P.dispute(p, b2)).to.be.revertedWith("Share already disputed");
            });

            it("only a backer with locked funds disputes, and only inside the window", async function () {
                const p = await signed();
                await expect(P.dispute(p, b1)).to.be.revertedWith("Shares can only be disputed during the dispute window");
                await p.connect(contractor).declareDone();
                await expect(p.connect(outsider).dispute()).to.be.revertedWith("Only backers with locked funds can dispute");
                const d = await P.depositFor(p, b1);
                if (token) await token.connect(b1).approve(await p.getAddress(), d);
                await time.setNextBlockTimestamp(await p.reviewEnds());
                await p.connect(b1).dispute(token ? {} : { value: d }); // the last moment of the window
                await expect(P.dispute(p, b2)).to.be.revertedWith("Shares can only be disputed during the dispute window");
            });

            it("a deposit that is too low is refused; anything above it comes back", async function () {
                const p = await signed();
                await p.connect(contractor).declareDone();
                const d = deposit(E(60));
                if (kind === "native") {
                    await expect(p.connect(b1).dispute({ value: d - 1n })).to.be.revertedWith("Deposit too low");
                    expect(await P.gained(p, b1, () => p.connect(b1).dispute({ value: d + E(1) }))).to.equal(-d);
                } else {
                    await token.connect(b1).approve(await p.getAddress(), d - 1n);
                    await expect(p.connect(b1).dispute()).to.be.reverted;
                    await expect(p.connect(b1).dispute({ value: 1n })).to.be.revertedWith("This project is paid in its token");
                    await token.connect(b1).approve(await p.getAddress(), d + E(1));
                    expect(await P.gained(p, b1, () => p.connect(b1).dispute())).to.equal(-d);
                }
            });

            it("whatever is not disputed is paid when the window closes, while the disputed shares wait", async function () {
                const p = await signed();
                await p.connect(contractor).declareDone();
                await P.dispute(p, b2);
                await P.passReview(p);
                await expect(p.connect(contractor).withdrawAsContractor()).to.emit(p, "UndisputedReleased").withArgs(E(70));
                expect(await p.stage()).to.equal(Stage.Review); // the disputed share still waits on the contractor
                expect(await p.availableToContractor()).to.equal(0n);
                // The backers who didn't dispute have spent their share; the one who did hasn't yet
                expect(await p.spentBy(b1.address)).to.equal(E(60));
                expect(await p.spentBy(b2.address)).to.equal(0n);
                expect(await held(p)).to.equal(E(30) + deposit(E(30)));
                await expect(p.connect(b2).withdrawAsContributor()).to.be.revertedWith(
                    "Withdrawals only allowed when the project is open, pending or closed.");
            });
        });

        describe("Contesting", function () {
            async function disputedBy(backers) {
                const p = await signed();
                await p.connect(contractor).declareDone();
                for (const b of backers) await P.dispute(p, b);
                return p;
            }

            it("the contractor contests only after the window, only once and only by matching the deposits", async function () {
                const p = await disputedBy([b1, b2]);
                const fee = deposit(E(60)) + deposit(E(30));
                await expect(P.contest(p, contractor)).to.be.revertedWith("The dispute window is still open");
                await P.passReview(p);
                await expect(p.connect(b1).contest()).to.be.revertedWith("Only the contractor can contest");
                if (kind === "native") {
                    await expect(p.connect(contractor).contest({ value: fee - 1n })).to.be.revertedWith("Deposit too low");
                }
                await expect(P.contest(p, contractor)).to.emit(p, "DisputeContested").withArgs(contractor.address, fee)
                    .and.to.emit(p, "ProjectDisputed").withArgs(contractor.address);
                expect(await p.stage()).to.equal(Stage.Dispute);
                expect(await p.contractorDeposit()).to.equal(fee);
                expect(await p.arbitrationDeadline()).to.equal(BigInt(await time.latest()) + 30n * BigInt(DAY));
                await expect(P.contest(p, contractor)).to.be.revertedWith("The dispute window is still open");
            });

            it("there is nothing to contest when nobody disputed", async function () {
                const p = await disputedBy([]);
                await P.passReview(p);
                await expect(p.connect(contractor).contest()).to.be.revertedWith("Nothing is disputed");
            });

            it("a contractor who doesn't contest in time concedes: disputing backers get share and deposit back", async function () {
                const p = await disputedBy([b2, b3]);
                await P.passReview(p);
                await p.closeReview(); // pays the undisputed share; the disputes still wait
                expect(await p.stage()).to.equal(Stage.Review);
                await time.setNextBlockTimestamp(await p.contestDeadline());
                await p.closeReview();
                expect(await p.stage()).to.equal(Stage.Review); // the last moment to contest hasn't passed
                await expect(P.contest(p, contractor)).to.be.revertedWith("The time to contest has ended");
                await expect(p.connect(outsider).closeReview()).to.emit(p, "DisputeUncontested").withArgs(contractor.address, E(40));
                expect(await p.stage()).to.equal(Stage.Closed);
                expect(await P.gained(p, b2, () => p.connect(b2).withdrawAsContributor())).to.equal(E(30) + deposit(E(30)));
                expect(await P.gained(p, b3, () => p.connect(b3).withdrawAsContributor())).to.equal(E(10) + deposit(E(10)));
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(0n);
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(60)));
                expect(await p.spentBy(b2.address)).to.equal(0n);
                expect(await p.spentBy(b1.address)).to.equal(E(60));
                expect(await held(p)).to.equal(0n);
            });

            it("a disputing backer's withdrawal closes an uncontested project by itself", async function () {
                const p = await disputedBy([b2]);
                await time.increaseTo((await p.contestDeadline()) + 1n);
                expect(await P.gained(p, b2, () => p.connect(b2).withdrawAsContributor())).to.equal(E(30) + deposit(E(30)));
                expect(await p.stage()).to.equal(Stage.Closed);
            });
        });

        describe("The ruling", function () {
            // b2 (30) and b3 (10) dispute, the contractor contests, b1 (60) is paid at the window's close
            async function contested() {
                const p = await signed();
                await P.toDispute(p, contractor, [b2, b3]);
                return p;
            }
            const D = E(40), F = deposit(E(30)) + deposit(E(10));

            for (const percent of [0n, 100n, 60n, 33n]) {
                it(`a ruling of ${percent}% for the contractor divides every disputed share and the arbiter fee that way`, async function () {
                    const p = await contested();
                    const treasuryBefore = await P.balanceOf(p, registry);
                    await p.connect(arbiter).arbitrate(percent, "ruling");
                    expect(await p.stage()).to.equal(Stage.Appealable);
                    await time.increaseTo((await p.appealEnds()) + 1n);
                    // The arbiter's fee is the deposits of one side; the contractor gets back what the ruling
                    // doesn't make them pay
                    const arbiterGain = await P.gained(p, arbiter, async () => {
                        const before = await P.balanceOf(p, contractor);
                        const tx = await p.connect(arbiter).finalizeArbitration();
                        await tx.wait();
                        expect((await P.balanceOf(p, contractor)) - before).to.equal(F * percent / 100n);
                        return tx;
                    });
                    expect(arbiterGain).to.equal(F - platformFee(F));
                    expect(await p.stage()).to.equal(Stage.Closed);

                    // The contractor: the undisputed 60 and `percent` of the disputed 40, in one withdrawal
                    const share = E(60) + D * percent / 100n;
                    expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(share));
                    // Each disputing backer: the rest of their share, and the part of the deposit the ruling leaves them
                    for (const [b, v] of [[b2, E(30)], [b3, E(10)]]) {
                        const back = v * (100n - percent) / 100n + deposit(v) * (100n - percent) / 100n;
                        expect(await P.gained(p, b, () => p.connect(b).withdrawAsContributor())).to.equal(back);
                        expect(await p.spentBy(b.address)).to.equal(v + deposit(v) - back);
                    }
                    expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(0n);
                    // The treasury: the platform fee on the contractor's payout and on the arbiter's fee
                    expect((await P.balanceOf(p, registry)) - treasuryBefore).to.equal(platformFee(share) + platformFee(F));
                    // Nothing is owed that the project doesn't hold: at most rounding dust stays behind
                    expect(await held(p)).to.be.lt(10n);
                });
            }

            it("the arbiter rules only inside the timeout; after it, both sides get their deposits back and backers their shares", async function () {
                const p = await contested();
                await time.increaseTo((await p.arbitrationDeadline()) + 1n);
                await expect(p.connect(arbiter).arbitrate(50, "late")).to.be.revertedWith("The arbitration period has ended");
                expect(await P.gained(p, contractor, () => p.connect(outsider).arbitrationPeriodExpired(), false)).to.equal(F);
                expect(await p.stage()).to.equal(Stage.Closed);
                expect(await P.gained(p, b2, () => p.connect(b2).withdrawAsContributor())).to.equal(E(30) + deposit(E(30)));
                expect(await P.gained(p, b3, () => p.connect(b3).withdrawAsContributor())).to.equal(E(10) + deposit(E(10)));
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(60)));
                expect(await held(p)).to.equal(0n);
            });

            it("the DAO rules in a silent arbiter's place, and the fee goes to the treasury", async function () {
                const p = await contested();
                await time.increase(Number((await p.terms()).appealPeriod) + 1);
                const treasuryBefore = await P.balanceOf(p, registry);
                await p.connect(timelock).daoOverrule(25, "dao");
                expect(await p.stage()).to.equal(Stage.Closed);
                expect((await P.balanceOf(p, registry)) - treasuryBefore).to.equal(F);
                expect(await P.gained(p, b2, () => p.connect(b2).withdrawAsContributor()))
                    .to.equal(E(30) * 75n / 100n + deposit(E(30)) * 75n / 100n);
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor()))
                    .to.equal(net(E(60) + D * 25n / 100n));
            });

            it("the DAO overrules a ruling inside the appeal period, and the arbiter is still paid", async function () {
                const p = await contested();
                await p.connect(arbiter).arbitrate(100, "ruling");
                expect(await P.gained(p, arbiter, () => p.connect(timelock).daoOverrule(0, "dao"), false)).to.equal(F - platformFee(F));
                expect(await p.disputeResolution()).to.equal(0n);
                // The contractor lost: the whole fee came out of their deposit, the backers' came back
                expect(await P.gained(p, b2, () => p.connect(b2).withdrawAsContributor())).to.equal(E(30) + deposit(E(30)));
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(60)));
            });
        });

        describe("One backer's vote decides one backer's money", function () {
            it("a contractor holding most of the project across addresses can't release the others' shares", async function () {
                // The contractor funds 80 of 100 from two addresses of their own; b3 holds the honest 20
                const [c1, c2] = [b1, b2];
                const p = await create();
                await P.fund(p, c1, E(50));
                await P.fund(p, c2, E(30));
                await P.fund(p, b3, E(20));
                await P.sign(p, contractor);
                await p.connect(contractor).declareDone(); // no work was done
                await P.dispute(p, b3);
                await P.passReview(p);
                // All the contractor's addresses can do is stay silent: they are paid their own 80 back, less fees
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(80)));
                await time.increaseTo((await p.contestDeadline()) + 1n);
                expect(await P.gained(p, b3, () => p.connect(b3).withdrawAsContributor())).to.equal(E(20) + deposit(E(20)));
            });

            it("a backer who stays silent is paid out with the rest: the window is their protection", async function () {
                const p = await signed();
                await p.connect(contractor).declareDone(); // right after signing
                await P.passReview(p);
                await p.closeReview();
                await expect(P.dispute(p, b1)).to.be.revertedWith("Shares can only be disputed during the dispute window");
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(0n);
            });

            it("a dispute over a tiny share holds nobody else's payout", async function () {
                const p = await create();
                await P.fund(p, b1, E(100));
                await P.fund(p, b3, 1000n);
                await P.sign(p, contractor);
                await p.connect(contractor).declareDone();
                await P.dispute(p, b3);
                await P.passReview(p);
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(100)));
            });

            it("a project that pays its own backer can't close before the dispute window has passed", async function () {
                // author, contractor and only backer: one member
                const p = await P.createProject(economy, { author: contractor, contractor, arbiter, token });
                await P.fund(p, contractor, E(10));
                await P.sign(p, contractor);
                await p.connect(contractor).declareDone();
                await expect(p.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
                expect(await p.spentBy(contractor.address)).to.equal(0n);
                expect((await economy.ledgerOf(contractor.address)).earnedAmounts.length).to.equal(0);
                await time.increaseTo((await p.reviewEnds()) - 1n);
                await expect(p.closeReview()).to.be.revertedWith("The dispute window is still open");
            });
        });

        describe("Terms are fixed when the parties are named", function () {
            it("a project carries the fees and periods of that moment", async function () {
                const p = await create({ duration: 9 * DAY });
                const t = await p.terms();
                expect([t.platformFeeBps, t.authorFeeBps, t.arbitrationFeeBps]).to.deep.equal([PLATFORM, AUTHOR, FEE]);
                expect([t.disputeWindow, t.contestWindow, t.arbitrationTimeout, t.appealPeriod, t.duration]).to.deep.equal(
                    [7n * BigInt(DAY), 3n * BigInt(DAY), 30n * BigInt(DAY), 7n * BigInt(DAY), 9n * BigInt(DAY)]);
            });

            it("an open project takes them when its parties are named, not when it was created", async function () {
                const p = await P.createProject(economy, { author, token });
                const open = await p.terms();
                // Until then it carries only the platform fee of its creation, for a veto
                expect([open.platformFeeBps, open.disputeWindow, open.duration]).to.deep.equal([PLATFORM, 0n, 0n]);
                await economy.connect(timelock).setPlatformFee(700);
                await economy.connect(timelock).setDisputeWindow(2 * DAY);
                await expect(p.connect(author).setParties(contractor.address, arbiter.address, "t", 5 * DAY)).to.emit(p, "TermsFixed");
                const t = await p.terms();
                expect([t.platformFeeBps, t.disputeWindow]).to.deep.equal([700n, 2n * BigInt(DAY)]);
            });

            it("a vote that raises the platform fee doesn't reach a project whose parties are named", async function () {
                const p = await signed();
                await economy.connect(timelock).setPlatformFee(5000);
                await economy.connect(timelock).setAuthorFee(2500);
                await P.release(p, contractor);
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(100)));
            });

            it("raising the platform fee and vetoing takes the old fee, not half the escrow", async function () {
                const p = await signed();
                await economy.connect(timelock).setPlatformFee(5000);
                const treasuryBefore = await P.balanceOf(p, registry);
                await p.connect(timelock).daoVeto();
                expect((await P.balanceOf(p, registry)) - treasuryBefore).to.equal(platformFee(E(100)));
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(E(60) - platformFee(E(60)));
            });

            it("an arbitration timeout of 0 voted in later doesn't close a dispute before the arbiter can act", async function () {
                const p = await signed();
                await economy.connect(timelock).setArbitrationTimeout(0);
                await P.toDispute(p, contractor, [b2]);
                await expect(p.arbitrationPeriodExpired()).to.be.revertedWith("Arbitration period has not expired yet");
                await p.connect(arbiter).arbitrate(100, "ruling");
            });

            it("an appeal period of 0 voted in later doesn't let the DAO overrule a dispute that just started", async function () {
                const p = await signed();
                await economy.connect(timelock).setAppealPeriod(0);
                await P.toDispute(p, contractor, [b2]);
                await time.increase(1);
                await expect(p.connect(timelock).daoOverrule(0, "dao"))
                    .to.be.revertedWith("DAO can only overrule an open ruling or a silent arbiter");
                await p.connect(arbiter).arbitrate(100, "ruling");
                expect(await p.appealEnds()).to.equal(BigInt(await time.latest()) + 7n * BigInt(DAY));
            });

            it("the windows and the arbiter fee voted in later apply to the next project only", async function () {
                const p = await signed();
                await economy.connect(timelock).setDisputeWindow(60);
                await economy.connect(timelock).setContestWindow(60);
                await economy.connect(timelock).setArbitrationFee(2500);
                await p.connect(contractor).declareDone();
                expect(await p.reviewEnds()).to.equal(BigInt(await time.latest()) + 7n * BigInt(DAY));
                await expect(P.dispute(p, b2)).to.emit(p, "ShareDisputed").withArgs(b2.address, E(30), deposit(E(30)));
                expect(await p.contestDeadline()).to.equal((await p.reviewEnds()) + 3n * BigInt(DAY));
                const next = await create();
                expect((await next.terms()).disputeWindow).to.equal(60n);
                expect((await next.terms()).arbitrationFeeBps).to.equal(2500n);
            });

            it("the windows can't be set to nothing or beyond a year", async function () {
                for (const set of ["setDisputeWindow", "setContestWindow"]) {
                    await expect(economy.connect(timelock)[set](0)).to.be.revertedWith("Period out of range");
                    await expect(economy.connect(timelock)[set](366 * DAY)).to.be.revertedWith("Period out of range");
                    await expect(economy.connect(outsider)[set](60)).to.be.revertedWith("Protected");
                }
            });
        });

        describe("The DAO's veto", function () {
            const afterFee = (x) => x * (10000n - PLATFORM) / 10000n;

            it("before the parties are named it takes the platform fee of the project's creation, not one raised for the occasion", async function () {
                const p = await P.createProject(economy, { author, token });
                await P.fund(p, b1, E(60));
                const treasuryBefore = await P.balanceOf(p, registry);
                // One proposal could raise the fee, veto and lower it again
                await economy.connect(timelock).setPlatformFee(5000);
                await p.connect(timelock).daoVeto();
                await economy.connect(timelock).setPlatformFee(100);
                expect((await P.balanceOf(p, registry)) - treasuryBefore).to.equal(E(60) / 100n);
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(afterFee(E(60)));
            });

            it("inside the dispute window it refunds every share, and the deposits in full", async function () {
                const p = await signed();
                await p.connect(contractor).declareDone();
                await P.dispute(p, b2);
                await p.connect(timelock).daoVeto();
                expect(await p.stage()).to.equal(Stage.Closed);
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(afterFee(E(60)));
                expect(await P.gained(p, b2, () => p.connect(b2).withdrawAsContributor())).to.equal(afterFee(E(30)) + deposit(E(30)));
                await expect(p.connect(contractor).withdrawAsContractor()).to.be.revertedWith("Nothing to withdraw");
                expect(await held(p)).to.equal(afterFee(E(10)));
            });

            it("after the window it reaches only the disputed shares: the undisputed ones are the contractor's", async function () {
                const p = await signed();
                await p.connect(contractor).declareDone();
                await P.dispute(p, b2);
                await P.passReview(p); // nobody has touched the project since the window closed
                const treasuryBefore = await P.balanceOf(p, registry);
                await p.connect(timelock).daoVeto();
                expect((await P.balanceOf(p, registry)) - treasuryBefore).to.equal(platformFee(E(30)));
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(70)));
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(0n);
                expect(await P.gained(p, b2, () => p.connect(b2).withdrawAsContributor())).to.equal(afterFee(E(30)) + deposit(E(30)));
                expect(await held(p)).to.equal(0n);
            });

            it("during arbitration it gives both sides their deposits back", async function () {
                const p = await signed();
                await P.toDispute(p, contractor, [b2]);
                await p.connect(arbiter).arbitrate(100, "ruling");
                expect(await P.gained(p, contractor, () => p.connect(timelock).daoVeto(), false)).to.equal(deposit(E(30)));
                expect(await P.gained(p, b2, () => p.connect(b2).withdrawAsContributor())).to.equal(afterFee(E(30)) + deposit(E(30)));
                expect(await P.gained(p, contractor, () => p.connect(contractor).withdrawAsContractor())).to.equal(net(E(70)));
                expect(await held(p)).to.equal(0n);
            });

            it("a project that has run its course by the clock can't be vetoed", async function () {
                const undisputed = await signed();
                await undisputed.connect(contractor).declareDone();
                await P.passReview(undisputed);
                await undisputed.connect(timelock).daoVeto();
                expect(await undisputed.vetoFeeBps()).to.equal(0n);
                expect(await P.gained(undisputed, contractor, () => undisputed.connect(contractor).withdrawAsContractor()))
                    .to.equal(net(E(100)));

                const uncontested = await signed();
                await uncontested.connect(contractor).declareDone();
                await P.dispute(uncontested, b2);
                await time.increaseTo((await uncontested.contestDeadline()) + 1n);
                await expect(uncontested.connect(timelock).daoVeto()).to.emit(uncontested, "DisputeUncontested");
                expect(await uncontested.vetoFeeBps()).to.equal(0n);
                expect(await P.gained(uncontested, b2, () => uncontested.connect(b2).withdrawAsContributor()))
                    .to.equal(E(30) + deposit(E(30)));
            });
        });

        describe("Immediate portions", function () {
            it("are paid at signing and are outside any dispute", async function () {
                const p = await create();
                await P.fund(p, b1, E(100), 2000); // 20 immediate, 80 locked
                expect(await P.gained(p, contractor, () => P.sign(p, contractor))).to.equal(E(20) - E(20) * AUTHOR / 10000n);
                await p.connect(contractor).declareDone();
                await expect(P.dispute(p, b1)).to.emit(p, "ShareDisputed").withArgs(b1.address, E(80), deposit(E(80)));
                await time.increaseTo((await p.contestDeadline()) + 1n);
                expect(await P.gained(p, b1, () => p.connect(b1).withdrawAsContributor())).to.equal(E(80) + deposit(E(80)));
            });

            it("pay the author's fee but no platform fee, and earn nobody reputation", async function () {
                const p = await create();
                await P.fund(p, b1, E(100), 2000);
                const treasuryBefore = await P.balanceOf(p, registry);
                const authorGain = await P.gained(p, author, () => P.sign(p, contractor), false);
                expect(authorGain).to.equal(E(20) * AUTHOR / 10000n);
                expect(await P.balanceOf(p, registry)).to.equal(treasuryBefore);
                for (const who of [contractor, author]) {
                    expect((await economy.ledgerOf(who.address)).earnedAmounts.length).to.equal(0);
                }
                // When the work is paid for, the backer has spent the locked 80, not the 100
                await P.release(p, contractor);
                expect(await p.spentBy(b1.address)).to.equal(E(80));
            });

            it("funding, signing and giving the work up mints no reputation and pays no fee", async function () {
                // One member in every role, turning the same money over
                const p = await P.createProject(economy, { author: contractor, contractor, arbiter: contractor, token });
                await P.fund(p, contractor, E(100), 2000);
                const before = await P.balanceOf(p, contractor);
                const treasuryBefore = await P.balanceOf(p, registry);
                await P.sign(p, contractor);
                await p.connect(contractor).reimburse();
                await p.connect(contractor).withdrawAsContributor();
                expect(await p.spentBy(contractor.address)).to.equal(0n);
                const ledger = await economy.ledgerOf(contractor.address);
                expect([ledger.earnedAmounts.length, ledger.spentAmounts.length]).to.deep.equal([0, 0]);
                expect(await P.balanceOf(p, registry)).to.equal(treasuryBefore);
                if (token) expect(await P.balanceOf(p, contractor)).to.equal(before + E(100)); // all of it back
            });
        });

        describe("Reputation ledger", function () {
            it("a backer's lost deposit counts as spending, and the arbiter's fee as earning", async function () {
                const p = await signed();
                await P.toDispute(p, contractor, [b2]);
                await p.connect(arbiter).arbitrate(100, "ruling");
                await time.increaseTo((await p.appealEnds()) + 1n);
                await p.finalizeArbitration();
                const F = deposit(E(30));
                const currency = token ? await token.getAddress() : await economy.NATIVE_CURRENCY();
                const spent = await economy.ledgerOf(b2.address);
                expect(spent.spentTokens).to.deep.equal([currency]);
                expect(spent.spentAmounts).to.deep.equal([E(30) + F]);
                const earned = await economy.ledgerOf(arbiter.address);
                expect(earned.earnedAmounts).to.deep.equal([F - platformFee(F)]);
            });
        });
    });
}
