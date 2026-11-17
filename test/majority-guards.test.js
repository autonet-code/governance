const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createJurisdiction, prepare, REP } = require("./helpers/jurisdiction");

// What an ordinary majority can't do (second review round): each case was first reproduced against
// the code before its fix. a holds 60%, b 40%: a passes ordinary proposals alone, not constitutional ones.
describe("Majority guards", function () {
    let a, b, x;
    const E = (n) => ethers.parseEther(String(n));
    const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

    before(async function () {
        [, a, b, x] = await ethers.getSigners();
    });

    async function dao(o = {}) {
        const j = await createJurisdiction(a, { members: [a.address, b.address], amounts: [REP(600), REP(400)], votingPeriod: 60, ...o });
        for (const m of [a, b]) await j.rep.connect(m).delegate(m.address);
        await time.increase(1);
        return j;
    }
    let n = 0;
    // Proposed and passed by a over b's Against (so ordinary); returns the description to queue and execute by
    async function proposeVoted(j, call) {
        const d = `g${n++}`;
        const rc = await (await j.dao.connect(a).propose(...call, d)).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        await time.increase(1);
        await j.dao.connect(b).castVote(id, 0);
        await j.dao.connect(a).castVote(id, 1);
        return { d, id };
    }
    async function run(j, call) {
        const { d } = await proposeVoted(j, call);
        await j.dao.queue(...call, ethers.id(d));
        return j.dao.execute(...call, ethers.id(d));
    }

    it("the Economy's project implementations are fixed once the timelock governs it", async function () {
        const j = await dao({ modules: ["economy"] });
        const evil = await (await ethers.getContractFactory("EvilProject")).deploy();
        const ev = await evil.getAddress();
        await expect(j.economy.connect(a).setImplementations(ev, ev)).to.be.revertedWith("Protected");
        const call = [[await j.economy.getAddress()], [0n], [j.economy.interface.encodeFunctionData("setImplementations", [ev, ev])]];
        await expect(run(j, call)).to.be.reverted;
        expect(await j.economy.erc20ProjectImplementation()).to.not.equal(ev);
    });

    it("the processor refuses a Registry that only answers for the victim", async function () {
        const j = await dao();
        const fake = await (await ethers.getContractFactory("FakeRegistry")).deploy(j.core.timelock, j.core.token);
        const core = { ...j.core, registry: await fake.getAddress() };
        await expect(j.s.processor.checkCore(core)).to.be.revertedWithCustomError(j.s.processor, "NotAJurisdiction");
        const inst = await prepare(j.s, x, core, "economy");
        await expect(j.s.processor.installCalls(await inst.setup.getAddress(), inst.id))
            .to.be.revertedWithCustomError(j.s.processor, "NotAJurisdiction");
    });

    it("a reward epoch's claim window is fixed when it starts, never below 30 days, so it can't be cut short", async function () {
        const j = await dao();
        await a.sendTransaction({ to: j.core.registry, value: E(10) });
        const rep = j.rep.interface, r = j.registry.interface;
        await run(j, [[j.core.token], [0n], [rep.encodeFunctionData("startPassiveEpoch", [E(9), NATIVE])]]);
        const epoch = await j.rep.currentRewardEpoch();
        const purpose = await j.rep.rewardPurpose(epoch, NATIVE);
        expect(await j.registry.rewardGrace(purpose)).to.equal(30n * 86400n);
        await run(j, [[j.core.registry, j.core.token], [0n, 0n],
            [r.encodeFunctionData("editRegistry", ["benefits.claim.gracePeriod", "1"]), rep.encodeFunctionData("startPassiveEpoch", [1n, NATIVE])]]);
        await time.increase(5);
        const take = [[j.core.registry], [0n], [r.encodeFunctionData("reclaimEarmarkedFunds", [epoch, NATIVE])]];
        await expect(run(j, take)).to.be.reverted;
        await j.rep.connect(b).claimReward(epoch);
        expect(await j.rep.hasClaimedReward(epoch, b.address)).to.equal(true);
    });

    it("a reward epoch's claim window is capped at 365 days, so a huge setting can't reserve its budget for good", async function () {
        const j = await dao();
        await a.sendTransaction({ to: j.core.registry, value: E(10) });
        const rep = j.rep.interface, r = j.registry.interface;
        await run(j, [[j.core.registry, j.core.token], [0n, 0n],
            [r.encodeFunctionData("editRegistry", ["benefits.claim.gracePeriod", (2n ** 255n).toString()]),
             rep.encodeFunctionData("startPassiveEpoch", [E(9), NATIVE])]]);
        const epoch = await j.rep.currentRewardEpoch();
        expect(await j.registry.rewardGrace(await j.rep.rewardPurpose(epoch, NATIVE))).to.equal(365n * 86400n);
        await run(j, [[j.core.token], [0n], [rep.encodeFunctionData("startPassiveEpoch", [1n, NATIVE])]]);
        await time.increase(365 * 86400 + 1);
        await run(j, [[j.core.registry], [0n], [r.encodeFunctionData("reclaimEarmarkedFunds", [epoch, NATIVE])]]);
        expect(await j.registry.earmarkedFunds(await j.rep.rewardPurpose(epoch, NATIVE))).to.equal(0n);
    });

    it("the spend window can't be set long enough to overflow the meter", async function () {
        const j = await dao();
        const r = j.registry.interface;
        await expect(run(j, [[j.core.registry], [0n], [r.encodeFunctionData("setWindowDuration", [ethers.MaxUint256])]])).to.be.reverted;
        expect(await j.registry.MAX_WINDOW_DURATION()).to.equal(365n * 86400n);
    });

    it("the modules.* markers are constitutional", async function () {
        const j = await dao({ modules: ["economy"] });
        const call = [[j.core.registry], [0n], [j.registry.interface.encodeFunctionData("editRegistry", ["modules.economy", ""])]];
        const rc = await (await j.dao.connect(a).propose(...call, "clear the marker")).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        expect(await j.dao.proposalSupermajority(id)).to.equal(6667n);
        await time.increase(1);
        await j.dao.connect(a).castVote(id, 1);
        await j.dao.connect(b).castVote(id, 0);
        expect(await j.dao.state(id)).to.equal(3n); // Defeated: 60% can't reach two thirds
        expect(await j.registry.getRegistryValue("modules.economy")).to.not.equal("");
    });

    it("a proposal that became protected after it was proposed is refused at execution", async function () {
        const j = await dao();
        const r = j.registry.interface;
        await run(j, [[j.core.registry], [0n], [r.encodeFunctionData("setSpendCap", [NATIVE, 100n])]]);
        // Keeping the cap at 100 is ordinary when proposed; after an emergency lowering to 10 it would raise it
        const keep = [[j.core.registry], [0n], [r.encodeFunctionData("setSpendCap", [NATIVE, 100n])]];
        const { d, id } = await proposeVoted(j, keep);
        expect(await j.dao.proposalSupermajority(id)).to.equal(0n);
        await run(j, [[j.core.registry], [0n], [r.encodeFunctionData("setSpendCap", [NATIVE, 10n])]]);
        await j.dao.queue(...keep, ethers.id(d));
        await expect(j.dao.execute(...keep, ethers.id(d))).to.be.revertedWithCustomError(j.dao, "ProtectedSinceProposed");
        expect(await j.registry.maxPerWindow(NATIVE)).to.equal(10n);
    });

    it("only the governor executes on the timelock, so its check at execution can't be bypassed", async function () {
        const j = await dao();
        const EXECUTOR = await j.timelock.EXECUTOR_ROLE();
        expect(await j.timelock.hasRole(EXECUTOR, ethers.ZeroAddress)).to.equal(false);
        expect(await j.timelock.hasRole(EXECUTOR, j.core.governor)).to.equal(true);
        // Anyone may still call the governor's execute
        const call = [[j.core.registry], [0n], [j.registry.interface.encodeFunctionData("editRegistry", ["k", "v"])]];
        const { d } = await proposeVoted(j, call);
        await j.dao.queue(...call, ethers.id(d));
        await j.dao.connect(x).execute(...call, ethers.id(d));
        expect(await j.registry.getRegistryValue("k")).to.equal("v");
    });
});
