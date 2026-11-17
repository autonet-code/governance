const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createJurisdiction, REP } = require("./helpers/jurisdiction");

// Options mode is for a source's election call only. Any other call on an approved source (the
// AnchorElection's setParams, say) is an ordinary proposal: counted For/Against/Abstain, so the REP
// that opposes it can defeat it.
describe("Calls on an option source other than its election", function () {
    let a, b;
    const DEFEATED = 3n;

    before(async function () {
        [, a, b] = await ethers.getSigners();
    });

    it("a quorum holder can't pass setParams on the election over everyone else's opposition", async function () {
        // a holds 5% (over the 4% quorum), b the other 95%
        const j = await createJurisdiction(a, {
            members: [a.address, b.address], amounts: [REP(50), REP(950)], votingPeriod: 60, modules: ["autonet"],
        });
        for (const m of [a, b]) await j.rep.connect(m).delegate(m.address);
        await time.increase(1);
        const d = await j.s.setups.autonet.deploymentOf(j.installs.autonet.id);
        const election = new ethers.Contract(d.anchorElection, require("./fixtures/autonet/AnchorElection.json").abi, a);
        expect(await j.dao.optionSources(d.anchorElection)).to.equal(true);

        // One proposer, a 100% proposer floor, one option per ballot: honest closes can't register
        const call = [[d.anchorElection], [0n], [election.interface.encodeFunctionData("setParams", [1, 1_000_000, 1, 2])]];
        const rc = await (await j.dao.connect(a).propose(...call, "Tune the election")).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        await time.increase(1);

        expect(await j.dao.optionSourceOf(id)).to.equal(ethers.ZeroAddress);
        await j.dao.connect(a).castVote(id, 1);
        await j.dao.connect(b).castVote(id, 0);   // Against, 95%
        expect(await j.dao.state(id)).to.equal(DEFEATED);
        expect(await election.maxOptions()).to.equal(8n);
    });
});
