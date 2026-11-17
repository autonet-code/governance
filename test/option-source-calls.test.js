const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createJurisdiction, REP } = require("./helpers/jurisdiction");

// Options mode is for a source's election call only (IOptionSource.isElectionCall). Any other call on
// an approved source (the AnchorElection's setParams, say) is counted For/Against/Abstain, and is
// constitutional: it decides how the source's elections run, like the governor's own settings.
describe("Calls on an option source other than its election", function () {
    let a, b;
    const DEFEATED = 3n;

    before(async function () {
        [, a, b] = await ethers.getSigners();
    });

    async function setup(amounts) {
        const j = await createJurisdiction(a, {
            members: [a.address, b.address], amounts, votingPeriod: 60, modules: ["autonet"],
        });
        for (const m of [a, b]) await j.rep.connect(m).delegate(m.address);
        await time.increase(1);
        const d = await j.s.setups.autonet.deploymentOf(j.installs.autonet.id);
        const election = new ethers.Contract(d.anchorElection, require("./fixtures/autonet/AnchorElection.json").abi, a);
        expect(await j.dao.optionSources(d.anchorElection)).to.equal(true);
        return { j, election, source: d.anchorElection };
    }

    async function propose(j, data, target, description) {
        const call = [[target], [0n], [data]];
        const rc = await (await j.dao.connect(a).propose(...call, description)).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        await time.increase(1);
        return id;
    }

    // One proposer, a 100% proposer floor, one option per ballot: honest closes can't register
    const TAKEOVER = [1, 1_000_000, 1, 2];

    it("a quorum holder can't pass setParams on the election over everyone else's opposition", async function () {
        // a holds 5% (over the 4% quorum), b the other 95%
        const { j, election, source } = await setup([REP(50), REP(950)]);
        const id = await propose(j, election.interface.encodeFunctionData("setParams", TAKEOVER), source, "Tune the election");
        expect(await j.dao.optionSourceOf(id)).to.equal(ethers.ZeroAddress);
        await j.dao.connect(a).castVote(id, 1);
        await j.dao.connect(b).castVote(id, 0);   // Against, 95%
        expect(await j.dao.state(id)).to.equal(DEFEATED);
        expect(await election.maxOptions()).to.equal(8n);
    });

    it("setParams is constitutional: a 60% majority can't pass it", async function () {
        const { j, election, source } = await setup([REP(600), REP(400)]);
        const id = await propose(j, election.interface.encodeFunctionData("setParams", TAKEOVER), source, "Tune the election");
        expect(await j.dao.proposalSupermajority(id)).to.equal(6667n);
        await j.dao.connect(a).castVote(id, 1);
        await j.dao.connect(b).castVote(id, 0);
        expect(await j.dao.state(id)).to.equal(DEFEATED);
    });

    it("the election call is proposed by its source alone, which needs no REP, and runs as an unprotected election", async function () {
        const { j, election, source } = await setup([REP(600), REP(400)]);
        const call = [[source], [0n], [election.interface.encodeFunctionData("anchorWinner", [1, 0])], "Anchor epoch 1"];
        await expect(j.dao.connect(a).propose(...call)).to.be.revertedWithCustomError(j.dao, "GovernorRestrictedProposer");
        await ethers.provider.send("hardhat_impersonateAccount", [source]);
        await ethers.provider.send("hardhat_setBalance", [source, "0x56BC75E2D63100000"]);
        const rc = await (await j.dao.connect(await ethers.getSigner(source)).propose(...call)).wait();
        const id = rc.logs.map((l) => { try { return j.dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        expect(await j.rep.getVotes(source)).to.equal(0n);
        expect(await j.dao.optionSourceOf(id)).to.equal(source);
        expect(await j.dao.proposalSupermajority(id)).to.equal(0n);
    });
    it("a member can't propose an epoch's election, so can't cancel it or run it ahead of its time", async function () {
        const { j, election, source } = await setup([REP(600), REP(400)]);
        for (const [epoch, attempt] of [[1, 0], [5, 0], [1, 3]]) {
            const call = [[source], [0n], [await election.callOf(epoch, attempt)], await election.descriptionOf(epoch, attempt)];
            await expect(j.dao.connect(b).propose(...call)).to.be.revertedWithCustomError(j.dao, "GovernorRestrictedProposer");
            expect(await j.dao.proposalSnapshot(await election.proposalIdOf(epoch, attempt))).to.equal(0n);
        }
    });
});
