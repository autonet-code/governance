const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createJurisdiction, govern, REP } = require("./helpers/jurisdiction");

// The Registry's spend guard holds against the vote it resists: raising an armed cap, removing a cap or
// shortening the window is constitutional; arming an unmetered token or lowering a cap stays ordinary.
// Judged against the Registry when proposed.
describe("Spend guard changes by vote", function () {
    let a, b, x, j, r, NATIVE;
    const E = (n) => ethers.parseEther(String(n));
    const DEFEATED = 3n;

    before(async function () {
        [, a, b, x] = await ethers.getSigners();
        j = await createJurisdiction(a, { members: [a.address, b.address], amounts: [REP(600), REP(400)], votingPeriod: 60 });
        for (const m of [a, b]) await j.rep.connect(m).delegate(m.address);
        await a.sendTransaction({ to: j.core.registry, value: E(10) });
        await time.increase(1);
        r = j.registry.interface;
        NATIVE = await j.registry.NATIVE_TOKEN();
        // Armed by an ordinary vote: 1 ETH a window
        await govern(j.dao, a, [[j.core.registry], [0n], [r.encodeFunctionData("setSpendCap", [NATIVE, E(1)])]], "Arm");
        expect(await j.registry.maxPerWindow(NATIVE)).to.equal(E(1));
    });

    let n = 0;
    async function propose(calls, target = j.core.registry) {
        const call = [calls.map(() => target), calls.map(() => 0n), calls];
        const description = `p${n++}`;
        const rc = await (await j.dao.connect(a).propose(...call, description)).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        return { id, call, description };
    }
    const bps = async (calls, target) => j.dao.proposalSupermajority((await propose(calls, target)).id);

    it("a majority can't lift the cap and drain the treasury in one proposal", async function () {
        const { id } = await propose([r.encodeFunctionData("setSpendCap", [NATIVE, 0]), r.encodeFunctionData("transferETH", [x.address, E(10)])]);
        expect(await j.dao.proposalSupermajority(id)).to.equal(6667n);
        await time.increase(1);
        await j.dao.connect(a).castVote(id, 1);   // 60% For, short of two thirds
        await j.dao.connect(b).castVote(id, 0);   // and the bar is out of reach
        expect(await j.dao.state(id)).to.equal(DEFEATED);
        expect(await ethers.provider.getBalance(j.core.registry)).to.equal(E(10));
    });

    it("raising an armed cap or removing a cap is protected, even a removal where none is armed yet", async function () {
        expect(await bps([r.encodeFunctionData("setSpendCap", [NATIVE, E(2)])])).to.equal(6667n);
        expect(await bps([r.encodeFunctionData("setSpendCap", [NATIVE, 0])])).to.equal(6667n);
        const unmetered = await j.rep.getAddress();
        expect(await bps([r.encodeFunctionData("setSpendCap", [unmetered, 0])])).to.equal(6667n);
    });

    it("arming an unmetered token, lowering a cap or keeping it stays ordinary", async function () {
        const unmetered = await j.rep.getAddress();
        expect(await bps([r.encodeFunctionData("setSpendCap", [unmetered, E(5)])])).to.equal(0n);
        expect(await bps([r.encodeFunctionData("setSpendCap", [NATIVE, E("0.5")])])).to.equal(0n);
        expect(await bps([r.encodeFunctionData("setSpendCap", [NATIVE, E(1)])])).to.equal(0n);
    });

    it("shortening the window is protected, lengthening it or keeping it is not", async function () {
        const week = await j.registry.windowDuration();
        expect(await bps([r.encodeFunctionData("setWindowDuration", [week - 1n])])).to.equal(6667n);
        expect(await bps([r.encodeFunctionData("setWindowDuration", [week])])).to.equal(0n);
        expect(await bps([r.encodeFunctionData("setWindowDuration", [week * 2n])])).to.equal(0n);
    });

    it("a target that can't answer counts as loosening, and so does short calldata", async function () {
        expect(await bps([r.encodeFunctionData("setSpendCap", [NATIVE, E("0.5")])], x.address), "EOA").to.equal(6667n);
        expect(await bps([r.encodeFunctionData("setWindowDuration", [10n ** 9n])], await j.dao.getAddress()), "governor").to.equal(6667n);
        expect(await bps([r.encodeFunctionData("setWindowDuration", [10n ** 9n])], j.installs?.x ?? await (await ethers.getContractFactory("CloneMaker")).deploy().then((c) => c.getAddress())), "no such view").to.equal(6667n);
        expect(await bps([r.encodeFunctionData("setSpendCap", [NATIVE, E("0.5")]).slice(0, 2 + 2 * 40)]), "short").to.equal(6667n);
    });

    it("tightening by an ordinary vote takes effect", async function () {
        await govern(j.dao, a, [[j.core.registry], [0n], [r.encodeFunctionData("setSpendCap", [NATIVE, E("0.5")])]], "Tighten");
        expect(await j.registry.maxPerWindow(NATIVE)).to.equal(E("0.5"));
    });
});
