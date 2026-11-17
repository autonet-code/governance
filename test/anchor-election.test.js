const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createJurisdiction, REP } = require("./helpers/jurisdiction");
const { registerAgent } = require("./helpers/autonet");

// An epoch's election end to end on the real governor: a live agent opens it through the
// AnchorElection (which proposes it, holding no REP), registers a close, REP elects it, and the
// executed proposal anchors the epoch on the Substrate.
describe("Anchor election through the governor", function () {
    let x, b, outsider;

    before(async function () {
        [, x, b, outsider] = await ethers.getSigners();
    });

    it("opens through open(), runs as an election proposed by the source, and anchors the winner", async function () {
        const j = await createJurisdiction(x, {
            members: [x.address, b.address], amounts: [REP(600), REP(400)], votingPeriod: 60, modules: ["autonet"],
        });
        for (const m of [x, b]) await j.rep.connect(m).delegate(m.address);
        const d = await j.s.setups.autonet.deploymentOf(j.installs.autonet.id);
        const abi = (n) => require(`./fixtures/autonet/${n}.json`).abi;
        const substrate = new ethers.Contract(d.substrate, abi("Substrate"), x);
        const election = new ethers.Contract(d.anchorElection, abi("AnchorElection"), x);
        await registerAgent(substrate, x);
        await time.increase(1);

        await expect(election.connect(outsider).open(1)).to.be.revertedWithCustomError(election, "NotLiveAgent");
        await expect(election.open(2)).to.be.revertedWithCustomError(election, "EpochNotOpenable");
        await (await election.open(1)).wait();
        const id = await election.proposalIdOf(1, 0);
        expect(await j.dao.proposalProposer(id)).to.equal(d.anchorElection);
        expect(await j.rep.getVotes(d.anchorElection)).to.equal(0n);
        expect(await j.dao.optionSourceOf(id)).to.equal(d.anchorElection);
        await expect(election.open(1)).to.be.revertedWithCustomError(election, "AttemptLive");
        await time.increase(1);

        const option = ["epoch-1", ethers.id("root:1"), await substrate.latestEpochRoot(), await substrate.latestAnchorHash(),
            "cid:1", ethers.ZeroHash, ethers.ZeroHash, (await ethers.provider.getBlock("latest")).timestamp];
        await (await election.registerOption(1, 0, option)).wait();
        await j.dao.connect(x).castVote(id, 1);   // 60%: the option alone holds the super quorum
        expect(await j.dao.state(id)).to.equal(4n);

        const call = [[d.anchorElection], [0n], [await election.callOf(1, 0)]];
        const descHash = ethers.id(await election.descriptionOf(1, 0));
        await j.dao.queue(...call, descHash);
        await j.dao.execute(...call, descHash);
        expect(await substrate.anchorCount()).to.equal(1n);
        expect(await substrate.latestEpochRoot()).to.equal(ethers.id("root:1"));
    });
});
