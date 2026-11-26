const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const { autonet, registerAgent, anchorArgs, claimLeaf } = require("./helpers/autonet");
const { deployClone } = require("./helpers/clones");

// ToolBond against the real Substrate, a RepToken and a Registry holding the charter and the value
// index (a 6-decimal USDC at parity 1e30, so 1 USDC is 1 value unit). The deployer mints the test
// tokens, is the RepToken's admin (to grant the bond slasher rights) and the Registry's owner; a plain
// signer is the timelock, so it anchors epochs and rules on verdicts directly.
//
// REP: a1 300, a2 200, a3 100, author 400 (total 1000). The charter has two value axes.
describe("ToolBond", function () {
    let deployer, timelock, author, a1, a2, a3, outsider;
    let substrate, rep, registry, bond, treasury, usdc, TOKEN;

    const USD = (n) => ethers.parseUnits(String(n), 6);
    const PARITY_ONE = 10n ** 30n; // 1 unit of a 6-decimal token = 1e6 value units
    const parityKey = (token) => `jurisdiction.parity.${token.toLowerCase()}`;
    const REP = (n) => ethers.parseEther(String(n));
    const ONE = ethers.parseEther("1");
    const DIGEST = ethers.id("tool manifest v1");
    const MIN_STAKE = USD(100);
    const DAY = 86400;
    const PARAMS = {
        minStake: MIN_STAKE, revealWindow: DAY, degradeBps: 1000, authorSlashBps: 10000, unbondDelay: 14 * DAY,
        reviewerShareBps: 4000,
    };
    const CHARTER = '{"axes":[{"id":"care","thesis":"Kind."},{"id":"growth","thesis":"Grows."}]}';
    const NO = -128;
    const UNINFORMATIVE = 2n ** 64n - 1n;
    const EVIDENCE = ethers.id("evidence");
    const TAG = ethers.id("autonet.tool_concluded");
    const batches = new Map();
    let anchors = 0;

    // One int8 per charter axis
    const scores = (...s) => ethers.hexlify(Uint8Array.from(s.map((x) => (x + 256) % 256)));
    // A review: the four fixed fields, then the charter axes (50 on both by default)
    const review = ({ c = 50, s = 50, n = 50, m = 0, axes = scores(50, 50), digest = DIGEST } = {}) =>
        ({ digest, correctness: c, simplicity: s, novelty: n, malware: m, scores: axes, evidenceHash: EVIDENCE });
    const malware = (digest = DIGEST) => review({ m: 1, digest });
    const clean = (digest = DIGEST) => review({ digest });

    async function fund(signer, amount, token = usdc) {
        await token.mint(signer.address, amount);
        await token.connect(signer).approve(await bond.getAddress(), ethers.MaxUint256);
    }

    // A token of the index: a mock with `decimals`, at `parity`
    async function indexToken(decimals = 6, parity = PARITY_ONE, name = "MockIndexToken", args = null) {
        const t = await ethers.deployContract(name, args ?? [`T${decimals}`, `T${decimals}`, decimals]);
        await registry.editRegistry(parityKey(await t.getAddress()), parity.toString());
        return t;
    }

    // The treasury's due: what it was paid and what it is owed
    async function treasuryHas(token = TOKEN) {
        return (await usdc.attach(token).balanceOf(treasury)) + (await bond.treasuryOwed(token));
    }

    // Commit a batch for the current epoch
    async function commit(signer, reviews) {
        const epoch = await bond.currentEpoch();
        const salt = ethers.hexlify(ethers.randomBytes(32));
        batches.set(`${epoch}:${signer.address}`, { reviews, salt });
        await bond.connect(signer).commit(await bond.commitmentOf(epoch, signer.address, reviews, salt), reviews.length);
        return epoch;
    }

    async function reveal(signer, epoch, from = signer) {
        const { reviews, salt } = batches.get(`${epoch}:${signer.address}`);
        return bond.connect(from).reveal(epoch, signer.address, reviews, salt);
    }

    // The DAO anchors the epoch, closing it; `root` is the close's agentMintRoot. Returns the anchor's index.
    async function anchor(root = ethers.ZeroHash) {
        await time.increase(60);
        await substrate.connect(timelock).anchor(...(await anchorArgs(substrate, `epoch-${anchors++}`, root)));
        return (await substrate.anchorCount()) - 1n;
    }

    // Commit each batch, anchor, reveal them all, and wait out the reveal window
    async function epochWith(entries) {
        let epoch;
        for (const [s, reviews] of entries) epoch = await commit(s, reviews);
        await anchor();
        for (const [s] of entries) await reveal(s, epoch);
        await time.increase(PARAMS.revealWindow + 1);
        return epoch;
    }

    async function claimAll(epoch, signers, digest = DIGEST) {
        for (const s of signers) await bond.claim(digest, epoch, s.address);
    }

    // A concluded tool's leaf in the close's agentMintRoot, with the close's share of yes in bps
    const leaf = (digest, bps) => ethers.keccak256(ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "bytes32", "uint256"], [TAG, digest, bps])));
    const pair = (x, y) => ethers.keccak256(ethers.concat(x < y ? [x, y] : [y, x]));

    // The close names the tool concluded, by default with 5/6 of its REP saying malware; anyone records it
    async function concludeTool(digest = DIGEST, bps = 8333) {
        const index = await anchor(leaf(digest, bps));
        await bond.conclude(digest, index, bps, []);
        return bond.verdicts(digest);
    }

    beforeEach(async function () {
        [deployer, timelock, author, a1, a2, a3, outsider] = await ethers.getSigners();
        anchors = 0;
        rep = await deployClone("RepToken", "Rep", "REP", deployer.address, timelock.address,
            [a1.address, a2.address, a3.address, author.address], [REP(300), REP(200), REP(100), REP(400)]);
        registry = await deployClone("Registry", deployer.address, ethers.ZeroAddress);
        await registry.editRegistry("jurisdiction.autonet.charter", CHARTER);
        treasury = await registry.getAddress();
        usdc = await indexToken(6, PARITY_ONE, "MockIndexToken", ["USD Coin", "USDC", 6]);
        TOKEN = await usdc.getAddress();
        substrate = await autonet("Substrate", deployer).deploy(treasury, timelock.address, ethers.ZeroAddress, treasury, 250, 5000);
        bond = await deployClone("ToolBond", await substrate.getAddress(),
            await rep.getAddress(), treasury, timelock.address, PARAMS);
        await rep.setSlasher(await bond.getAddress(), true);

        await registerAgent(substrate, author, "0x01");
        await substrate.connect(author).registerTool(DIGEST);
        await fund(author, USD(1000));
        await bond.connect(author).bond(DIGEST, TOKEN, MIN_STAKE);
        for (const s of [a1, a2, a3, outsider]) await fund(s, USD(100));
        await time.increase(1);
    });

    describe("RepToken slashers", function () {
        it("only slashers burn, capped at the balance, and reassign no more than they burned", async function () {
            await expect(rep.connect(outsider).slash(a3.address, 1)).to.be.revertedWith("RepToken: Not a slasher");
            await rep.setSlasher(outsider.address, true);
            await rep.connect(outsider).slash(a3.address, REP(150));
            expect(await rep.balanceOf(a3.address)).to.equal(0);
            expect(await rep.slashedCredit(outsider.address)).to.equal(REP(100));

            await expect(rep.connect(outsider).reassign(a1.address, REP(101))).to.be.revertedWith("RepToken: Exceeds slashed credit");
            await rep.connect(outsider).reassign(a1.address, REP(100));
            expect(await rep.totalSupply()).to.equal(REP(1000));
            expect(await rep.delegates(a1.address)).to.equal(a1.address); // recipient votes for itself
        });
    });

    describe("bonding", function () {
        it("only the tool's Substrate author can bond, and the tool counts once the stake reaches the minimum", async function () {
            const d2 = ethers.id("tool manifest v2");
            await substrate.connect(author).registerTool(d2);
            await expect(bond.connect(outsider).bond(d2, TOKEN, MIN_STAKE)).to.be.revertedWithCustomError(bond, "NotAuthor");
            await bond.connect(author).bond(d2, TOKEN, USD(60));
            expect(await bond.isBonded(d2)).to.equal(false);
            await bond.connect(author).bond(d2, TOKEN, USD(40));
            expect(await bond.isBonded(d2)).to.equal(true);
        });

        it("a stake leaves only after the delay and once every round on the tool is finalized", async function () {
            await bond.connect(author).requestUnbond(DIGEST);
            expect(await bond.isBonded(DIGEST)).to.equal(false);
            // Still reviewable while unbonding
            const epoch = await commit(a1, [clean()]);
            await anchor();
            await reveal(a1, epoch);
            await expect(bond.connect(author).withdraw(DIGEST)).to.be.revertedWithCustomError(bond, "TooEarly");
            await time.increase(PARAMS.unbondDelay + 1);
            await expect(bond.connect(author).withdraw(DIGEST)).to.be.revertedWithCustomError(bond, "RoundActive");
            await bond.finalize(DIGEST, epoch, 10);
            await expect(bond.connect(outsider).withdraw(DIGEST)).to.be.revertedWithCustomError(bond, "NotAuthor");
            const before = await usdc.balanceOf(author.address);
            await bond.connect(author).withdraw(DIGEST);
            expect(await usdc.balanceOf(author.address)).to.equal(before + MIN_STAKE);
        });
    });

    describe("index tokens", function () {
        const D2 = ethers.id("tool manifest v2");

        beforeEach(async function () {
            await substrate.connect(author).registerTool(D2);
        });

        it("a bond takes only a token of the index, and keeps it while it holds anything", async function () {
            const stray = await ethers.deployContract("MockIndexToken", ["Stray", "STR", 6]); // no parity
            await fund(author, USD(500), stray);
            await expect(bond.connect(author).bond(D2, await stray.getAddress(), MIN_STAKE))
                .to.be.revertedWithCustomError(bond, "NotInIndex");
            const dai = await indexToken(18, 10n ** 18n);
            await fund(author, ethers.parseEther("500"), dai);
            await expect(bond.connect(author).bond(DIGEST, await dai.getAddress(), ethers.parseEther("1")))
                .to.be.revertedWithCustomError(bond, "WrongToken");
            // Once everything left, the tool can bond in another token
            await bond.connect(author).requestUnbond(DIGEST);
            await time.increase(PARAMS.unbondDelay + 1);
            await bond.connect(author).withdraw(DIGEST);
            await expect(bond.connect(author).bond(DIGEST, await dai.getAddress(), ethers.parseEther("100")))
                .to.emit(bond, "Bonded").withArgs(DIGEST, author.address, await dai.getAddress(),
                    ethers.parseEther("100"), ethers.parseEther("100"), USD(100));
            expect(await bond.isBonded(DIGEST)).to.equal(true);
        });

        it("values an 18-decimal token at its parity: 1 DAI at 1e18 is one unit", async function () {
            const dai = await indexToken(18, 10n ** 18n);
            await fund(author, ethers.parseEther("500"), dai);
            // Less than one value base unit (1e12 wei of DAI) is dust, not a stranger to the index
            await expect(bond.connect(author).bond(D2, await dai.getAddress(), 10n ** 12n - 1n))
                .to.be.revertedWithCustomError(bond, "DustAmount");
            await bond.connect(author).bond(D2, await dai.getAddress(), ethers.parseEther("99"));
            expect(await bond.isBonded(D2)).to.equal(false);
            await bond.connect(author).bond(D2, await dai.getAddress(), ethers.parseEther("1"));
            expect((await bond.bonds(D2)).value).to.equal(USD(100));
            expect(await bond.isBonded(D2)).to.equal(true);
        });

        it("a deposit keeps the value it was posted at: a parity edit or delisting unbonds nothing", async function () {
            await registry.editRegistry(parityKey(TOKEN), (PARITY_ONE / 2n).toString()); // USDC now counts half
            expect(await bond.isBonded(DIGEST)).to.equal(true);
            await bond.connect(author).bond(D2, TOKEN, MIN_STAKE); // posted at the new parity: worth 50
            expect((await bond.bonds(D2)).value).to.equal(USD(50));
            expect(await bond.isBonded(D2)).to.equal(false);
            await registry.editRegistry(parityKey(TOKEN), "");      // out of the index
            expect(await bond.isBonded(DIGEST)).to.equal(true);
            await expect(bond.connect(author).bond(D2, TOKEN, MIN_STAKE)).to.be.revertedWithCustomError(bond, "NotInIndex");
            // Bounties still go in the bond's token: they are paid out in it, whatever its index value
            await bond.connect(a1).addBounty(DIGEST, USD(5));
            expect((await bond.bonds(DIGEST)).bounty).to.equal(USD(5));
        });

        it("a token that takes a cut on transfer is refused", async function () {
            const cut = await indexToken(6, PARITY_ONE, "CutToken", [100]); // 1%
            await fund(author, USD(500), cut);
            await expect(bond.connect(author).bond(D2, await cut.getAddress(), MIN_STAKE))
                .to.be.revertedWithCustomError(bond, "ShortReceipt").withArgs(MIN_STAKE, MIN_STAKE * 99n / 100n);
        });

        it("a token whose transfers return nothing bonds and pays out", async function () {
            const usdt = await ethers.deployContract("NoReturnToken", []);
            await registry.editRegistry(parityKey(await usdt.getAddress()), PARITY_ONE.toString());
            await usdt.mint(author.address, MIN_STAKE);
            await usdt.connect(author).approve(await bond.getAddress(), MIN_STAKE);
            await bond.connect(author).bond(D2, await usdt.getAddress(), MIN_STAKE);
            expect(await bond.isBonded(D2)).to.equal(true);
            await bond.connect(author).requestUnbond(D2);
            await time.increase(PARAMS.unbondDelay + 1);
            await bond.connect(author).withdraw(D2);
            expect(await usdt.balanceOf(author.address)).to.equal(MIN_STAKE);
        });

        it("a round's bounty parts are owed in the token it finalized in, even after the bond moves to another token", async function () {
            // Another tool's USDC stake sits in the same contract
            await fund(author, USD(500));
            await bond.connect(author).bond(D2, TOKEN, MIN_STAKE);
            await registry.editRegistry("jurisdiction.autonet.mint_gate_rep_bps", "10000");
            await bond.connect(outsider).addBounty(D2, USD(100));
            const epoch = await epochWith([[a1, [clean(D2)]], [a2, [clean(D2)]]]);
            await bond.finalize(D2, epoch, 10);
            expect((await bond.roundBounty(D2, epoch)).token).to.equal(TOKEN);
            // Nobody claims yet; the author leaves and bonds again in an 18-decimal token
            await bond.connect(author).requestUnbond(D2);
            await time.increase(PARAMS.unbondDelay + 1);
            await bond.connect(author).withdraw(D2);
            const dai = await indexToken(18, 10n ** 18n);
            await fund(author, ethers.parseEther("500"), dai);
            await bond.connect(author).bond(D2, await dai.getAddress(), ethers.parseEther("100"));
            // The parts are still USDC, paid out of the round's own USDC
            const [b1, b2] = [await usdc.balanceOf(a1.address), await usdc.balanceOf(a2.address)];
            await bond.claim(D2, epoch, a1.address);
            await bond.claim(D2, epoch, a2.address);
            expect(await usdc.balanceOf(a1.address) - b1).to.equal(USD(30));
            expect(await usdc.balanceOf(a2.address) - b2).to.equal(USD(20));
            expect(await dai.balanceOf(a1.address)).to.equal(0);
            // The other tool's stake is whole: it withdraws in full
            await bond.connect(author).requestUnbond(DIGEST);
            await time.increase(PARAMS.unbondDelay + 1);
            const before = await usdc.balanceOf(author.address);
            await bond.connect(author).withdraw(DIGEST);
            expect(await usdc.balanceOf(author.address) - before).to.equal(MIN_STAKE);
            // Every USDC has left: both stakes, the parts and the unspent bounty (paid to the treasury at withdraw)
            expect(await usdc.balanceOf(treasury)).to.equal(USD(50));
            expect(await usdc.balanceOf(await bond.getAddress())).to.equal(0);
        });

        it("a paused token holds up only its own payout, never a verdict or a claim", async function () {
            const paused = await indexToken(6, PARITY_ONE, "PausableToken", []);
            const P = await paused.getAddress();
            await fund(author, USD(500), paused);
            await bond.connect(author).bond(D2, P, MIN_STAKE);
            await fund(outsider, USD(100), paused);
            await registry.editRegistry("jurisdiction.autonet.mint_gate_rep_bps", "10000");
            await bond.connect(outsider).addBounty(D2, USD(100));
            const epoch = await epochWith([[a1, [malware(D2)]], [a2, [malware(D2)]]]);
            await paused.setPaused(true);
            await bond.finalize(D2, epoch, 10);
            await expect(bond.claim(D2, epoch, a1.address))
                .to.emit(bond, "PayDeferred").withArgs(a1.address, P, USD(30));
            expect(await bond.owed(a1.address, P)).to.equal(USD(30));
            const index = await anchor(leaf(D2, 10000));
            await expect(bond.conclude(D2, index, 10000, [])).to.emit(bond, "MalwareSlashed");
            expect(await bond.treasuryOwed(P)).to.equal(MIN_STAKE);
            await expect(bond.payOut(a1.address, P)).to.be.reverted;
            await paused.setPaused(false);
            await expect(bond.payOut(a1.address, P)).to.emit(bond, "PaidOut").withArgs(a1.address, P, USD(30));
            await bond.payTreasury(P);
            expect(await paused.balanceOf(treasury)).to.equal(MIN_STAKE);
            await expect(bond.payOut(a1.address, P)).to.be.revertedWithCustomError(bond, "NothingToClaim");
            // A withdraw while the token is paused: the unspent bounty is owed to the treasury, not lost
            await bond.connect(author).requestUnbond(D2);
            await time.increase(PARAMS.unbondDelay + 1);
            await paused.setPaused(true);
            await expect(bond.connect(author).withdraw(D2))
                .to.emit(bond, "PayDeferred").withArgs(treasury, P, USD(50));
            expect(await bond.treasuryOwed(P)).to.equal(USD(50));
            await paused.setPaused(false);
            await bond.payTreasury(P);
            expect(await paused.balanceOf(treasury)).to.equal(MIN_STAKE + USD(50));
        });

        it("a withdraw while the token is paused leaves the stake owed, paid later by payOut or payOutTo", async function () {
            const paused = await indexToken(6, PARITY_ONE, "PausableToken", []);
            const P = await paused.getAddress();
            await fund(author, USD(500), paused);
            await bond.connect(author).bond(D2, P, MIN_STAKE);
            await bond.connect(author).requestUnbond(D2);
            await time.increase(PARAMS.unbondDelay + 1);
            await paused.setPaused(true);
            await expect(bond.connect(author).withdraw(D2))
                .to.emit(bond, "PayDeferred").withArgs(author.address, P, MIN_STAKE)
                .and.to.emit(bond, "Unbonded").withArgs(D2, author.address, MIN_STAKE, 0);
            expect(await bond.owed(author.address, P)).to.equal(MIN_STAKE);
            expect((await bond.bonds(D2)).stake).to.equal(0);
            await paused.setPaused(false);
            // An author the token refuses can have it paid elsewhere; only its own owed amount
            await expect(bond.connect(author).payOutTo(P, ethers.ZeroAddress)).to.be.revertedWithCustomError(bond, "ZeroAddress");
            await expect(bond.connect(outsider).payOutTo(P, outsider.address)).to.be.revertedWithCustomError(bond, "NothingToClaim");
            await expect(bond.connect(author).payOutTo(P, a2.address))
                .to.emit(bond, "PaidOut").withArgs(a2.address, P, MIN_STAKE);
            expect(await paused.balanceOf(a2.address)).to.equal(MIN_STAKE);
            expect(await bond.owed(author.address, P)).to.equal(0);
        });
    });

    describe("bounty", function () {
        const GATE = "jurisdiction.autonet.mint_gate_rep_bps";
        const sanctionKey = (a) => `sanction.${a.toLowerCase()}`;

        // a1 (300 REP) and a2 (200 REP) agree, so both are fully accurate
        async function agreeingRound() {
            return epochWith([[a1, [clean()]], [a2, [clean()]]]);
        }

        // The claim makes the part owed; anyone pays it out
        async function paid(epoch, signer) {
            const before = await usdc.balanceOf(signer.address);
            await bond.claim(DIGEST, epoch, signer.address);
            if (await bond.owed(signer.address, TOKEN) > 0n) await bond.connect(outsider).payOut(signer.address, TOKEN);
            return await usdc.balanceOf(signer.address) - before;
        }

        it("anyone adds to a bonded tool's bounty", async function () {
            await expect(bond.connect(outsider).addBounty(ethers.id("no bond"), USD(1))).to.be.revertedWithCustomError(bond, "NotBonded");
            await bond.connect(author).addBounty(DIGEST, USD(30));
            await expect(bond.connect(outsider).addBounty(DIGEST, USD(20)))
                .to.emit(bond, "BountyAdded").withArgs(DIGEST, outsider.address, USD(20), USD(50));
            expect((await bond.bonds(DIGEST)).bounty).to.equal(USD(50));
        });

        it("a round pays each review bounty x its REP / the REP needed x its accuracy", async function () {
            await registry.editRegistry(GATE, "10000"); // a tool needs all 1000 REP
            await bond.connect(author).addBounty(DIGEST, USD(100));
            const epoch = await agreeingRound();
            await bond.finalize(DIGEST, epoch, 10);
            const b = await bond.roundBounty(DIGEST, epoch);
            expect(b.base).to.equal(USD(100));
            expect(b.need).to.equal(REP(1000));
            expect(b.pool).to.equal(USD(50));
            expect((await bond.bonds(DIGEST)).bounty).to.equal(USD(50));
            await expect(bond.claim(DIGEST, epoch, a1.address))
                .to.emit(bond, "BountyPaid").withArgs(DIGEST, epoch, a1.address, USD(30));
            expect(await paid(epoch, a2)).to.equal(USD(20));
        });

        it("parts that would overspend the bounty are scaled down together", async function () {
            // The default gate is 1% of REP (10): a1 alone covers it many times over
            await bond.connect(author).addBounty(DIGEST, USD(100));
            const epoch = await agreeingRound();
            await bond.finalize(DIGEST, epoch, 10);
            expect((await bond.roundBounty(DIGEST, epoch)).need).to.equal(REP(10));
            expect((await bond.bonds(DIGEST)).bounty).to.equal(0n);
            expect(await paid(epoch, a1)).to.equal(USD(60));
            expect(await paid(epoch, a2)).to.equal(USD(40));
        });

        it("a malformed gate reads as the default", async function () {
            await registry.editRegistry(GATE, "50%");
            await bond.connect(author).addBounty(DIGEST, USD(1));
            const epoch = await agreeingRound();
            await bond.finalize(DIGEST, epoch, 10);
            expect((await bond.roundBounty(DIGEST, epoch)).need).to.equal(REP(10));
        });

        it("a sanctioned reviewer or household takes nothing, and its part stays in the bounty", async function () {
            await registry.editRegistry(GATE, "10000");
            await registry.editRegistry(sanctionKey(a2.address), '{"until": 99999999999, "reason": "spam"}');
            await bond.connect(author).addBounty(DIGEST, USD(100));
            const epoch = await agreeingRound();
            await bond.finalize(DIGEST, epoch, 10);
            expect((await bond.bonds(DIGEST)).bounty).to.equal(USD(70));
            await expect(bond.claim(DIGEST, epoch, a2.address)).to.not.emit(bond, "BountyPaid");
            expect(await paid(epoch, a1)).to.equal(USD(30));
        });

        it("reads a sanction as in force unless it is JSON with an integer until already past", async function () {
            const key = sanctionKey(outsider.address);
            expect(await bond.sanctioned(outsider.address)).to.equal(false);
            for (const [value, inForce] of [["yes", true], ['{"until": 1}', false], ['{"until":99999999999}', true],
                ['{"reason":"x"}', true], ['{"until":"soon"}', true]]) {
                await registry.editRegistry(key, value);
                expect(await bond.sanctioned(outsider.address), value).to.equal(inForce);
            }
        });

        it("what's left goes to the treasury when the author withdraws, never to the author", async function () {
            await bond.connect(outsider).addBounty(DIGEST, USD(7));
            await bond.connect(author).requestUnbond(DIGEST);
            await time.increase(PARAMS.unbondDelay + 1);
            const before = await usdc.balanceOf(author.address);
            await expect(bond.connect(author).withdraw(DIGEST))
                .to.emit(bond, "Unbonded").withArgs(DIGEST, author.address, MIN_STAKE, USD(7));
            expect(await usdc.balanceOf(author.address) - before).to.equal(MIN_STAKE);
            // Paid in the same transaction
            expect(await usdc.balanceOf(treasury)).to.equal(USD(7));
            expect(await bond.treasuryOwed(TOKEN)).to.equal(0);
            await expect(bond.payTreasury(TOKEN)).to.be.revertedWithCustomError(bond, "NothingToClaim");
        });

        it("a bounty part is paid to its household in its claim (a refused transfer: the paused token test)", async function () {
            await registry.editRegistry(GATE, "10000");
            await bond.connect(author).addBounty(DIGEST, USD(100));
            const epoch = await agreeingRound();
            await bond.finalize(DIGEST, epoch, 10);
            const before = await usdc.balanceOf(a1.address);
            await expect(bond.connect(outsider).claim(DIGEST, epoch, a1.address))
                .to.emit(bond, "BountyPaid").withArgs(DIGEST, epoch, a1.address, USD(30))
                .and.to.emit(bond, "PaidOut").withArgs(a1.address, TOKEN, USD(30));
            expect(await usdc.balanceOf(a1.address) - before).to.equal(USD(30));
            expect(await bond.owed(a1.address, TOKEN)).to.equal(0);
        });
    });

    describe("commits and reveals", function () {
        it("epochs follow the anchors and record the charter's axes and the unscored default", async function () {
            expect(await bond.currentEpoch()).to.equal(0);
            await commit(a1, [clean()]);
            const info = await bond.epochInfo(0);
            expect(info.charterHash).to.equal(ethers.sha256(ethers.toUtf8Bytes(CHARTER)));
            expect(info.axisIds).to.deep.equal([ethers.id("care"), ethers.id("growth")]);
            expect(info.supply).to.equal(REP(1000));
            expect(info.revealDeadline).to.equal(0);
            expect(info.unscoredBps).to.equal(5000);
            await anchor();
            expect(await bond.currentEpoch()).to.equal(1);
            expect((await bond.epochInfo(0)).revealDeadline).to.be.greaterThan(0);
        });

        it("the unscored default is a Registry value, fixed per epoch; malformed or above 100% reads as 50%", async function () {
            const KEY = "jurisdiction.autonet.unscored_axis_bps";
            for (const [value, bps] of [["2500", 2500], ["10000", 10000], ["10001", 5000], ["0.5", 5000], ["", 5000]]) {
                await registry.editRegistry(KEY, value);
                const epoch = await commit(a1, [clean()]);
                await registry.editRegistry(KEY, "1"); // later edits don't move a started epoch
                expect((await bond.epochInfo(epoch)).unscoredBps, value).to.equal(bps);
                await anchor();
            }
        });

        it("a charter that isn't compact JSON with plain ids gives the epoch no axes, and reviews only the fixed fields", async function () {
            await registry.editRegistry("jurisdiction.autonet.charter", '{"axes":[{"id" : "care"}]}');
            const epoch = await epochWith([[a1, [review({ axes: "0x" })]], [a2, [review({ axes: "0x" })]]]);
            expect((await bond.epochInfo(epoch)).axisIds).to.deep.equal([]);
            await bond.finalize(DIGEST, epoch, 10);
            expect((await bond.reviewOf(DIGEST, epoch, a1.address)).accuracy).to.equal(ONE);
        });

        it("a commit needs its household's REP at the epoch's start, once per epoch, and takes no tokens", async function () {
            await expect(commit(outsider, [clean()])).to.be.revertedWithCustomError(bond, "NoWeight");
            const before = await usdc.balanceOf(a1.address);
            await commit(a1, [clean()]);
            await expect(commit(a1, [clean()])).to.be.revertedWithCustomError(bond, "AlreadyCommitted");
            expect(await usdc.balanceOf(a1.address)).to.equal(before);
        });

        it("reveals come after the anchor, within the window, matching the commit; anyone can relay them", async function () {
            const epoch = await commit(a1, [clean()]);
            await expect(reveal(a1, epoch)).to.be.revertedWithCustomError(bond, "TooEarly");
            await anchor();
            const { reviews } = batches.get(`${epoch}:${a1.address}`);
            await expect(bond.reveal(epoch, a1.address, reviews, ethers.ZeroHash)).to.be.revertedWithCustomError(bond, "BadReveal");
            await expect(reveal(a1, epoch, outsider)).to.emit(bond, "Reviewed") // relayed
                .withArgs(DIGEST, epoch, a1.address, 50, 50, 50, 0, scores(50, 50), REP(300), EVIDENCE);
            expect((await bond.reviewOf(DIGEST, epoch, a1.address)).reviewer).to.equal(a1.address);
            await expect(reveal(a1, epoch)).to.be.revertedWithCustomError(bond, "BadReveal");

            const late = await commit(a2, [clean()]);
            await anchor();
            await time.increase(PARAMS.revealWindow + 1);
            await expect(reveal(a2, late)).to.be.revertedWithCustomError(bond, "TooLate");
        });

        it("reviews that can't count are skipped without voiding the batch", async function () {
            const d2 = ethers.id("unbonded tool");
            const epoch = await commit(a1, [
                review({ c: NO }),                       // a fixed field missing
                review({ s: 255 }),
                review({ n: 101 }),
                review({ m: 2 }),
                review({ c: 101 }),
                review({ digest: d2 }),                  // no bond
                review({ axes: scores(50) }),            // wrong axis count
                review({ axes: scores(101, 0) }),        // out of range
                clean(),
                clean(),                                 // a repeat
            ]);
            await commit(author, [clean()]); // the author's own tool
            await anchor();
            await expect(reveal(a1, epoch)).to.emit(bond, "Revealed").withArgs(epoch, a1.address, 1);
            await reveal(author, epoch);
            expect((await bond.getRound(DIGEST, epoch)).reviewCount).to.equal(1);
        });

        it("a batch never revealed loses degradeBps of its REP per declared review", async function () {
            const epoch = await commit(a1, [clean(), clean(), clean()]);
            expect(await bond.reviewCountOf(epoch, a1.address)).to.equal(3);
            await anchor();
            await expect(bond.forfeit(epoch, a1.address)).to.be.revertedWithCustomError(bond, "TooEarly");
            await time.increase(PARAMS.revealWindow + 1);
            await expect(bond.connect(outsider).forfeit(epoch, a1.address))
                .to.emit(bond, "Forfeited").withArgs(epoch, a1.address, REP(90));
            expect(await rep.balanceOf(a1.address)).to.equal(REP(210)); // 300 - 3 x 10% x 300
            await expect(bond.forfeit(epoch, a1.address)).to.be.revertedWithCustomError(bond, "WrongStage");
        });

        it("a reveal must hold as many reviews as its commit declared", async function () {
            const epoch = await bond.currentEpoch();
            const reviews = [clean()];
            const salt = ethers.ZeroHash;
            await bond.connect(a1).commit(await bond.commitmentOf(epoch, a1.address, reviews, salt), 2);
            await anchor();
            await expect(bond.reveal(epoch, a1.address, reviews, salt)).to.be.revertedWithCustomError(bond, "BadReveal");
        });
    });

    describe("settlement", function () {
        it("accuracy weighs every field and axis the same; REP moves from inaccurate to accurate reviews, no tokens", async function () {
            const epoch = await epochWith([
                [a1, [clean()]],
                [a2, [clean()]],
                [a3, [review({ c: -100, s: 0, n: 0, m: 1, axes: scores(-100, -100) })]],
            ]);
            await bond.finalize(DIGEST, epoch, 10);

            // Means: correctness and axes (300x50 + 200x50 - 100x100) / 600 = 25; malware yes 100/600
            const c = await bond.roundAxis(DIGEST, epoch, 0);
            expect(c.sum / c.mass).to.equal(25);
            const m = await bond.roundAxis(DIGEST, epoch, 3);
            expect(m.sum).to.equal(REP(100) * 100n);
            expect(m.mass).to.equal(REP(600));
            // a1 against the others (a2 200, a3 100): correctness and both axes 1 - 50/200 = 0.75, simplicity
            // and novelty 1 - 16.67/100, malware 1 - 1/3: 4.5833 / 6
            const a1Acc = (await bond.reviewOf(DIGEST, epoch, a1.address)).accuracy;
            expect(a1Acc).to.be.within(763888888888888880n, 763888888888888890n);
            // a3 against a1 and a2: 0.25 x 3, 0.5 x 2, malware 0: 1.75 / 6
            expect((await bond.reviewOf(DIGEST, epoch, a3.address)).accuracy).to.be.within(291666666666666660n, 291666666666666670n);

            await claimAll(epoch, [a1, a2, a3]);
            for (const s of [a1, a2, a3]) expect(await bond.owed(s.address, TOKEN)).to.equal(0);
            // No REP created; rounding leaves a few wei burned
            expect(await rep.totalSupply()).to.be.within(REP(1000) - 10n, REP(1000));
            expect(await rep.balanceOf(a3.address)).to.be.lessThan(REP(100));
            expect(await rep.balanceOf(a1.address)).to.be.greaterThan(REP(300));
            await expect(bond.claim(DIGEST, epoch, a1.address)).to.be.revertedWithCustomError(bond, "NothingToClaim");

            // The tool's ratings carry the round: fixed fields keyed by index, axes by id
            const rating = await bond.toolRating(DIGEST, ethers.toBeHex(0, 32));
            expect(rating.mass).to.equal(REP(600));
            expect(rating.sum).to.equal(c.sum);
            expect((await bond.toolRating(DIGEST, ethers.toBeHex(3, 32))).sum).to.equal(m.sum);
            expect((await bond.toolRating(DIGEST, ethers.id("care"))).sum).to.equal(c.sum);
        });

        it("an unscored axis counts at the default with the review's weight, in the sums and in accuracy", async function () {
            // a1 leaves both axes unscored (50 at the default), a2 scores 50 and 100
            const epoch = await epochWith([
                [a1, [review({ axes: "0x" })]],
                [a2, [review({ axes: scores(50, NO) })]],
            ]);
            await bond.finalize(DIGEST, epoch, 10);
            expect((await bond.roundAxis(DIGEST, epoch, 4)).sum).to.equal(REP(500) * 50n);
            expect((await bond.roundAxis(DIGEST, epoch, 5)).mass).to.equal(REP(500));
            expect((await bond.reviewOf(DIGEST, epoch, a1.address)).accuracy).to.equal(ONE);

            await registry.editRegistry("jurisdiction.autonet.unscored_axis_bps", "10000"); // unscored is top
            const e1 = await epochWith([
                [a1, [review({ axes: scores(NO, 100) })]],
                [a2, [review({ axes: scores(100, 0) })]],
            ]);
            await bond.finalize(DIGEST, e1, 10);
            expect((await bond.roundAxis(DIGEST, e1, 4)).sum).to.equal(REP(500) * 100n);
            // Agree on correctness, simplicity, novelty, malware and care; growth 1 - 100/200
            expect((await bond.reviewOf(DIGEST, e1, a1.address)).accuracy).to.equal(ONE * 55n / 60n);
        });

        it("a lone reviewer is measured against no one, so it gains nothing and loses nothing", async function () {
            const epoch = await epochWith([[a3, [review({ c: 100, m: 1 })]]]);
            await bond.finalize(DIGEST, epoch, 10);
            expect((await bond.reviewOf(DIGEST, epoch, a3.address)).accuracy).to.equal(UNINFORMATIVE);
            await bond.claim(DIGEST, epoch, a3.address);
            expect(await rep.balanceOf(a3.address)).to.equal(REP(100));
        });

        it("finalize works in batches", async function () {
            const epoch = await epochWith([[a1, [clean()]], [a2, [clean()]], [a3, [clean()]]]);
            await bond.finalize(DIGEST, epoch, 2);
            expect((await bond.getRound(DIGEST, epoch)).stage).to.equal(2n); // Finalizing
            await expect(bond.claim(DIGEST, epoch, a1.address)).to.be.revertedWithCustomError(bond, "WrongStage");
            await bond.finalize(DIGEST, epoch, 2);
            expect((await bond.getRound(DIGEST, epoch)).stage).to.equal(3n); // Done
        });

        it("ratings accumulate across epochs", async function () {
            const e0 = await epochWith([[a1, [review({ c: 100 })]]]);
            await bond.finalize(DIGEST, e0, 10);
            const e1 = await epochWith([[a2, [review({ c: 0 })]]]);
            await bond.finalize(DIGEST, e1, 10);
            const c = await bond.toolRating(DIGEST, ethers.toBeHex(0, 32));
            expect(c.mass).to.equal(REP(500));
            expect(c.sum).to.equal(REP(300) * 100n);
            expect((await bond.toolRating(DIGEST, ethers.id("growth"))).mass).to.equal(REP(500));
        });
    });

    describe("malware", function () {
        // a1 and a2 say malware (500 of 600 REP), a3 doesn't
        async function malwareRound(digest = DIGEST) {
            const epoch = await epochWith([[a1, [malware(digest)]], [a2, [malware(digest)]], [a3, [clean(digest)]]]);
            await bond.finalize(digest, epoch, 10);
            return epoch;
        }
        const SHARE = 8333n * 10n ** 14n; // the close's 5/6, in bps
        const [NONE, BY_REVIEWERS, BY_DAO] = [0n, 1n, 2n];

        it("is judged when the anchored close names the tool concluded: more than half yes settles at once, to the treasury", async function () {
            await malwareRound();
            await expect(bond.conclude(DIGEST, 0, 8333, [])).to.be.revertedWithCustomError(bond, "BadProof");
            await expect(bond.conclude(ethers.id("no bond"), 0, 8333, [])).to.be.revertedWithCustomError(bond, "NotBonded");
            // A two-leaf close: the tool next to an earner's claim leaf
            const mintLeaf = claimLeaf(a1.address, [TOKEN], [5]);
            const index = await anchor(pair(leaf(DIGEST, 8333), mintLeaf));
            await expect(bond.conclude(DIGEST, index, 8333, [ethers.ZeroHash])).to.be.revertedWithCustomError(bond, "BadProof");
            // The share is the close's: another one doesn't prove
            await expect(bond.conclude(DIGEST, index, 4000, [mintLeaf])).to.be.revertedWithCustomError(bond, "BadProof");
            await expect(bond.conclude(DIGEST, index, 10001, [mintLeaf])).to.be.revertedWithCustomError(bond, "BadProof");

            const slashed = MIN_STAKE * SHARE / ONE;
            const burned = REP(400) * SHARE / ONE;
            await expect(bond.connect(outsider).conclude(DIGEST, index, 8333, [mintLeaf]))
                .to.emit(bond, "Concluded").withArgs(DIGEST, index, SHARE)
                .and.to.emit(bond, "MalwareSlashed").withArgs(DIGEST, BY_REVIEWERS, slashed, burned)
                .and.to.emit(bond, "AuthorRepBurned").withArgs(DIGEST, author.address, burned);
            const v = await bond.verdicts(DIGEST);
            expect([v.malware, v.cleared, v.share, v.repBurned]).to.deep.equal([BY_REVIEWERS, false, SHARE, burned]);
            expect(v.concludedAt).to.equal(await time.latest());
            expect((await bond.bonds(DIGEST)).stake).to.equal(MIN_STAKE - slashed);
            expect(await bond.treasuryOwed(TOKEN)).to.equal(slashed);
            expect((await bond.bonds(DIGEST)).value).to.equal(MIN_STAKE - slashed);
            expect(await rep.balanceOf(author.address)).to.equal(REP(400) - burned);
            await expect(bond.conclude(DIGEST, index, 8333, [mintLeaf])).to.be.revertedWithCustomError(bond, "WrongStage");

            // What's left leaves with the author as usual
            await bond.connect(author).requestUnbond(DIGEST);
            await time.increase(PARAMS.unbondDelay + 1);
            const before = await usdc.balanceOf(author.address);
            await bond.connect(author).withdraw(DIGEST);
            expect(await usdc.balanceOf(author.address) - before).to.equal(MIN_STAKE - slashed);
        });

        it("half or less saying yes concludes clean", async function () {
            const epoch = await epochWith([[a1, [clean()]], [a2, [malware()]], [a3, [malware()]]]); // 300 of 600
            await bond.finalize(DIGEST, epoch, 10);
            const index = await anchor(leaf(DIGEST, 5000));
            await expect(bond.conclude(DIGEST, index, 5000, [])).to.not.emit(bond, "MalwareSlashed");
            const v = await bond.verdicts(DIGEST);
            expect([v.malware, v.share]).to.deep.equal([NONE, ONE / 2n]);
            expect((await bond.bonds(DIGEST)).stake).to.equal(MIN_STAKE);
            expect(await rep.balanceOf(author.address)).to.equal(REP(400));
            await expect(bond.connect(timelock).clear(DIGEST)).to.be.revertedWithCustomError(bond, "WrongStage");
        });

        it("burns the author's REP by the share with no cap, even beyond the REP that said yes", async function () {
            const epoch = await epochWith([[a3, [malware()]]]);
            await bond.finalize(DIGEST, epoch, 10);
            await concludeTool(DIGEST, 10000);
            // share 1 and authorSlashBps 100%: all 400, though only a3's 100 said yes
            expect(await rep.balanceOf(author.address)).to.equal(0);
            expect((await bond.bonds(DIGEST)).stake).to.equal(0);
            expect(await treasuryHas()).to.equal(MIN_STAKE);
        });

        it("the DAO clears a reviewers' verdict at any time, and the REP burned for it goes back to the household", async function () {
            await malwareRound();
            await concludeTool();
            const burned = REP(400) * SHARE / ONE;
            await expect(bond.connect(outsider).clear(DIGEST)).to.be.revertedWithCustomError(bond, "NotTimelock");
            await time.increase(365 * DAY);
            await expect(bond.connect(timelock).clear(DIGEST))
                .to.emit(bond, "Cleared").withArgs(DIGEST, author.address, burned);
            expect(await rep.balanceOf(author.address)).to.equal(REP(400));
            const v = await bond.verdicts(DIGEST);
            expect([v.malware, v.cleared, v.share, v.repBurned]).to.deep.equal([BY_REVIEWERS, true, SHARE, 0n]);
            await expect(bond.connect(timelock).clear(DIGEST)).to.be.revertedWithCustomError(bond, "WrongStage");
            // The bond isn't restored here: the same proposal pays it back from the treasury
            expect((await bond.bonds(DIGEST)).stake).to.equal(MIN_STAKE - MIN_STAKE * SHARE / ONE);
        });

        it("the treasury pays back a cleared author by an ordinary proposal action", async function () {
            await malwareRound();
            await concludeTool();
            const slashed = MIN_STAKE * SHARE / ONE;
            await bond.payTreasury(TOKEN);
            // The Registry's owner (the timelock in a jurisdiction; the deployer here) sends it back
            await registry.transferERC20(TOKEN, author.address, slashed);
            expect(await usdc.balanceOf(treasury)).to.equal(0);
        });

        it("the DAO designates any bonded tool malware at any time: the whole bond to the treasury, no REP burned", async function () {
            await malwareRound();
            await expect(bond.connect(outsider).designate(DIGEST)).to.be.revertedWithCustomError(bond, "NotTimelock");
            await expect(bond.connect(timelock).designate(ethers.id("no bond"))).to.be.revertedWithCustomError(bond, "NotBonded");
            await expect(bond.connect(timelock).designate(DIGEST))
                .to.emit(bond, "MalwareSlashed").withArgs(DIGEST, BY_DAO, MIN_STAKE, 0)
                .and.to.not.emit(bond, "AuthorRepBurned");
            let v = await bond.verdicts(DIGEST);
            expect([v.concludedAt, v.malware, v.cleared, v.share, v.repBurned]).to.deep.equal([0n, BY_DAO, false, ONE, 0n]);
            expect(await treasuryHas()).to.equal(MIN_STAKE);
            expect(await rep.balanceOf(author.address)).to.equal(REP(400));
            expect(await bond.isBonded(DIGEST)).to.equal(false);

            // Its word stands over a later conclusion: recorded, nothing more
            const index = await anchor(leaf(DIGEST, 8333));
            await expect(bond.conclude(DIGEST, index, 8333, []))
                .to.emit(bond, "Concluded").withArgs(DIGEST, index, ONE)
                .and.to.not.emit(bond, "MalwareSlashed");
            v = await bond.verdicts(DIGEST);
            expect([v.malware, v.share]).to.deep.equal([BY_DAO, ONE]);
            expect(await rep.balanceOf(author.address)).to.equal(REP(400));

            // Cleared, and designated again
            await expect(bond.connect(timelock).clear(DIGEST)).to.emit(bond, "Cleared").withArgs(DIGEST, author.address, 0);
            await bond.connect(timelock).designate(DIGEST);
            v = await bond.verdicts(DIGEST);
            expect([v.malware, v.cleared]).to.deep.equal([BY_DAO, false]);
        });

        it("a designation over a reviewers' verdict takes the rest of the bond, and a clear gives back the REP the reviewers' verdict burned", async function () {
            await malwareRound();
            await concludeTool();
            const burned = REP(400) * SHARE / ONE;
            await expect(bond.connect(timelock).designate(DIGEST))
                .to.emit(bond, "MalwareSlashed").withArgs(DIGEST, BY_DAO, MIN_STAKE - MIN_STAKE * SHARE / ONE, 0);
            expect((await bond.verdicts(DIGEST)).repBurned).to.equal(burned);
            await expect(bond.connect(timelock).clear(DIGEST)).to.emit(bond, "Cleared").withArgs(DIGEST, author.address, burned);
            expect(await rep.balanceOf(author.address)).to.equal(REP(400));
        });

        it("a cleared tool concluding later isn't slashed again", async function () {
            await bond.connect(timelock).designate(DIGEST);
            await bond.connect(timelock).clear(DIGEST);
            await bond.connect(author).bond(DIGEST, TOKEN, MIN_STAKE); // the author tops up
            await malwareRound();
            await expect(bond.conclude(DIGEST, await anchor(leaf(DIGEST, 8333)), 8333, [])).to.not.emit(bond, "MalwareSlashed");
            expect((await bond.bonds(DIGEST)).stake).to.equal(MIN_STAKE);
            expect(await rep.balanceOf(author.address)).to.equal(REP(400));
        });

        it("an author can't withdraw while more than half the REP of the tool's finalized rounds says malware and it hasn't concluded", async function () {
            await malwareRound();
            await bond.connect(author).requestUnbond(DIGEST);
            await time.increase(PARAMS.unbondDelay + 1);
            await expect(bond.connect(author).withdraw(DIGEST)).to.be.revertedWithCustomError(bond, "MalwareSuspected");
            // Once it concludes, what's left of the bond can leave
            await concludeTool();
            await bond.connect(author).withdraw(DIGEST);
        });

        it("a DAO clear before the conclusion lifts the withdraw block", async function () {
            await malwareRound();
            await bond.connect(author).requestUnbond(DIGEST);
            await time.increase(PARAMS.unbondDelay + 1);
            await bond.connect(timelock).designate(DIGEST);
            await expect(bond.connect(author).withdraw(DIGEST)).to.be.revertedWithCustomError(bond, "MalwareSuspected");
            await bond.connect(timelock).clear(DIGEST);
            await bond.connect(author).withdraw(DIGEST);
        });

        it("rounds finalized after the conclusion still rate the tool", async function () {
            await malwareRound();
            await concludeTool();
            const later = await epochWith([[a1, [malware()]], [a2, [malware()]]]);
            await bond.finalize(DIGEST, later, 10);
            expect((await bond.toolRating(DIGEST, ethers.toBeHex(3, 32))).mass).to.equal(REP(600) + (await bond.getRound(DIGEST, later)).weight);
        });
    });

    // REP sits on owner wallets: a1 (300 REP) is a household whose agents h1 and h2 hold none
    describe("households", function () {
        let h1, h2, h3;
        beforeEach(async function () {
            [h1, h2, h3] = (await ethers.getSigners()).slice(7, 10);
            await registerAgent(substrate, h1, "0x11", a1);
            await registerAgent(substrate, h2, "0x12", a1);
            for (const s of [h1, h2, h3]) await fund(s, USD(200));
        });

        it("a revoked agent key can't bond a tool it registered while live", async function () {
            const tool = ethers.id("h1 tool");
            await substrate.connect(h1).registerTool(tool);
            await substrate.connect(a1).revokeAgent(h1.address, "0x");
            await expect(bond.connect(h1).bond(tool, TOKEN, MIN_STAKE)).to.be.revertedWithCustomError(bond, "NotLiveAgent");
            expect(await bond.bondHousehold(tool)).to.equal(ethers.ZeroAddress);
        });

        it("a revoked agent key can't commit for its household", async function () {
            await substrate.connect(a1).revokeAgent(h1.address, "0x");
            expect(await substrate.isLive(h1.address)).to.equal(false);
            await expect(commit(h1, [clean()])).to.be.revertedWithCustomError(bond, "NotLiveAgent");
            await commit(h2, [clean()]);
        });

        it("a bounty goes only to a bonded tool, not one that is unbonding", async function () {
            await bond.connect(author).requestUnbond(DIGEST);
            await expect(bond.connect(a1).addBounty(DIGEST, USD(50))).to.be.revertedWithCustomError(bond, "NotBonded");
        });

        it("an agent's review weighs its owner's REP at the epoch's start", async function () {
            const epoch = await commit(h1, [clean()]);
            expect((await bond.commits(epoch, h1.address)).weight).to.equal(REP(300));
            expect(await bond.householdOf(epoch, h1.address)).to.equal(a1.address);
            await anchor();
            await reveal(h1, epoch);
            expect((await bond.reviewOf(DIGEST, epoch, h1.address)).weight).to.equal(REP(300));
            expect((await bond.getRound(DIGEST, epoch)).weight).to.equal(REP(300));
        });

        it("a household weighs once per tool: its earliest commit carries it, whatever the reveal order", async function () {
            const epoch = await commit(h1, [clean()]);
            await commit(h2, [review({ c: -50, m: 1, axes: scores(-50, NO) })]);
            await commit(a2, [clean()]);
            await anchor();
            await reveal(h2, epoch); // weighs at first
            expect((await bond.reviewOf(DIGEST, epoch, h2.address)).weight).to.equal(REP(300));
            await expect(reveal(h1, epoch)).to.emit(bond, "ReviewUnweighted").withArgs(DIGEST, epoch, h2.address);
            await reveal(a2, epoch);

            expect((await bond.reviewOf(DIGEST, epoch, h1.address)).weight).to.equal(REP(300));
            expect((await bond.reviewOf(DIGEST, epoch, h2.address)).weight).to.equal(0);
            expect((await bond.getRound(DIGEST, epoch)).weight).to.equal(REP(500));
            // h2's values left with its weight, its unscored axis included
            for (const [i, sum] of [[0, 50n], [3, 0n], [4, 50n], [5, 50n]]) {
                const a = await bond.roundAxis(DIGEST, epoch, i);
                expect(a.sum, `field ${i}`).to.equal(REP(500) * sum);
                expect(a.mass).to.equal(REP(500));
            }
        });

        it("a later commit of the same household reviews at zero weight", async function () {
            const epoch = await commit(h1, [clean()]);
            await commit(h2, [clean()]);
            await anchor();
            await reveal(h1, epoch);
            await expect(reveal(h2, epoch)).to.not.emit(bond, "ReviewUnweighted");
            expect((await bond.reviewOf(DIGEST, epoch, h2.address)).weight).to.equal(0);
            expect((await bond.getRound(DIGEST, epoch)).weight).to.equal(REP(300));
        });

        it("REP a review loses or wins moves on its household, never on the agent key", async function () {
            const epoch = await epochWith([
                [h1, [review({ c: -100, axes: scores(-100, -100) })]],
                [a2, [review({ c: 100, axes: scores(100, 100) })]],
                [a3, [review({ c: 100, axes: scores(100, 100) })]],
            ]);
            await bond.finalize(DIGEST, epoch, 10);
            expect(await rep.balanceOf(a1.address)).to.be.lessThan(REP(300));
            await claimAll(epoch, [h1, a2, a3]);
            expect(await rep.balanceOf(h1.address)).to.equal(0);
            expect(await rep.totalSupply()).to.be.within(REP(1000) - 10n, REP(1000));
        });

        it("a withheld batch costs its household degradeBps of the REP it weighed", async function () {
            const epoch = await commit(h1, [clean()]);
            await anchor();
            await time.increase(PARAMS.revealWindow + 1);
            await bond.forfeit(epoch, h1.address);
            expect(await rep.balanceOf(a1.address)).to.equal(REP(270));
        });

        it("no household reviews its own tool, and malware slashes the household that bonded it, whoever owns the author later", async function () {
            const [h4, empty] = (await ethers.getSigners()).slice(10, 12);
            await registerAgent(substrate, h3, "0x13", a3);
            await registerAgent(substrate, h4, "0x14", a3);
            const tool = ethers.id("h3 tool");
            await substrate.connect(h3).registerTool(tool);
            await bond.connect(h3).bond(tool, TOKEN, MIN_STAKE);
            expect(await bond.bondHousehold(tool)).to.equal(a3.address);

            // The author agent moves to an empty wallet and tops up: the liability doesn't move
            const domain = { name: "AutonetSubstrate", version: "1",
                chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await substrate.getAddress() };
            const types = { OwnerBinding: [
                { name: "agent", type: "address" }, { name: "parent", type: "address" }, { name: "nonce", type: "uint256" }] };
            const sig = await empty.signTypedData(domain, types,
                { agent: h3.address, parent: ethers.ZeroAddress, nonce: await substrate.bindingNonce(h3.address) });
            await substrate.connect(h3).rotateOwner(empty.address, ethers.ZeroAddress, sig);
            await bond.connect(h3).bond(tool, TOKEN, USD(1));
            expect(await bond.bondHousehold(tool)).to.equal(a3.address);

            const epoch = await epochWith([
                [h1, [malware(tool)]],
                [a2, [malware(tool)]],
                [h4, [clean(tool)]], // a3's own household: refused
            ]);
            expect((await bond.reviewOf(tool, epoch, h4.address)).reviewer).to.equal(ethers.ZeroAddress);
            await bond.finalize(tool, epoch, 10);
            await concludeTool(tool, 10000);
            expect(await rep.balanceOf(a3.address)).to.equal(0); // share 1, authorSlashBps 100%
        });
    });

    describe("governance", function () {
        it("only the timelock sets parameters, within bounds", async function () {
            await expect(bond.connect(outsider).setParams(PARAMS)).to.be.revertedWithCustomError(bond, "NotTimelock");
            await expect(bond.connect(timelock).setParams({ ...PARAMS, degradeBps: 10001 })).to.be.revertedWithCustomError(bond, "BadParams");
            await expect(bond.connect(timelock).setParams({ ...PARAMS, revealWindow: 0 })).to.be.revertedWithCustomError(bond, "BadParams");
            await bond.connect(timelock).setParams({ ...PARAMS, unbondDelay: 3 * DAY });
            expect(await bond.unbondDelay()).to.equal(3 * DAY);
        });
    });
});
