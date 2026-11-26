const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

// A jurisdiction wired to the real autonet core contracts (test/fixtures/autonet, refreshed with
// scripts/sync-autonet-artifacts.js). Follows scripts/deploy-autonet-jurisdiction.js: jurisdiction
// suite -> Substrate (treasury and value index = Registry, governor = timelock) -> AutonetRepClaim ->
// minter grant and a USDC parity by proposal. Services are paid in the index's tokens. The member
// delegates to the agent, so the agent carries the REP majority that anchors (DAO proposals) need.
// The tests share state and run in order.

const { autonet, claimLeaf, anchorArgs, registerAgent } = require("./helpers/autonet");
const { createJurisdiction } = require("./helpers/jurisdiction");
const { deployClone } = require("./helpers/clones");

describe("Autonet integration (real Substrate and ServiceMarket)", function () {
    let deployer, member, buyer, agent, outsider;
    let registry, repToken, dao, timelockAddr, registryAddr, repTokenAddr;
    let substrate, repClaim, usdc, U, channel;

    const USDC = (n) => ethers.parseUnits(String(n), 6);
    // Jurisdiction parity: 1 USDC (6 dec) is worth 2 value units, so 1 USDC earned from a pool mints 2 REP
    const PARITY = 2n * 10n ** 30n;

    async function govern(targets, calldatas, description) {
        const values = targets.map(() => 0);
        const rc = await (await dao.connect(agent).propose(targets, values, calldatas, description)).wait();
        const id = rc.logs.map((l) => { try { return dao.interface.parseLog(l); } catch { return null; } })
            .find((e) => e && e.name === "ProposalCreated").args.proposalId;
        await dao.connect(agent).castVote(id, 1);
        await time.increase(121);
        const descriptionHash = ethers.id(description);
        await dao.queue(targets, values, calldatas, descriptionHash);
        await dao.execute(targets, values, calldatas, descriptionHash);
        expect(await dao.state(id)).to.equal(7n); // Executed
    }

    // An epoch anchor is a DAO proposal: the agent, holding the member's delegated REP, decides it alone
    async function anchorByProposal(epochId, claimRoot = ethers.ZeroHash) {
        const call = substrate.interface.encodeFunctionData("anchor", await anchorArgs(substrate, epochId, claimRoot));
        await govern([await substrate.getAddress()], [call], `Anchor epoch ${epochId}`);
    }

    before(async function () {
        [deployer, member, buyer, agent, outsider] = await ethers.getSigners();

        // Test-network timing: no voting delay, 2 minute vote, no timelock delay
        const j = await createJurisdiction(member, {
            name: "Autonet DAO", symbol: "AREP", members: [member.address], amounts: [ethers.parseEther("1000")],
            proposalThreshold: ethers.parseEther("10"),
        });
        registryAddr = j.core.registry;
        timelockAddr = j.core.timelock;
        repTokenAddr = j.core.token;

        registry = await ethers.getContractAt("Registry", registryAddr);
        repToken = await ethers.getContractAt("RepToken", repTokenAddr);
        dao = await ethers.getContractAt("HomebaseDAO", j.core.governor);
        await repToken.connect(member).delegate(agent.address);
        usdc = await ethers.deployContract("MockIndexToken", ["USD Coin", "USDC", 6]);
        U = await usdc.getAddress();
    });

    it("deploys the Substrate against the jurisdiction's treasury, value index and timelock", async function () {
        // Only the timelock anchors, so every anchor is a DAO proposal
        substrate = await autonet("Substrate", deployer).deploy(registryAddr, timelockAddr, ethers.ZeroAddress, registryAddr, 250, 5000);
        expect(await substrate.treasury()).to.equal(registryAddr);
        expect(await substrate.registry()).to.equal(registryAddr);
        expect(await substrate.governor()).to.equal(timelockAddr);
        // USDC is not in the index yet
        expect(await substrate.acceptsToken(U)).to.equal(false);
    });

    it("grants AutonetRepClaim minter rights and puts USDC in the index in one proposal", async function () {
        repClaim = await deployClone("AutonetRepClaim", await substrate.getAddress(), repTokenAddr, [], []);
        await govern(
            [repTokenAddr, registryAddr],
            [repToken.interface.encodeFunctionData("setMinter", [await repClaim.getAddress(), true]),
             registry.interface.encodeFunctionData("editRegistry", [`jurisdiction.parity.${U.toLowerCase()}`, PARITY.toString()])],
            "Attach Autonet: REP claim minter, USDC parity");
        expect(await repToken.minters(await repClaim.getAddress())).to.equal(true);
        expect(await substrate.acceptsToken(U)).to.equal(true);
        expect(await substrate["valueOf(address,uint256)"](U, USDC(1))).to.equal(2_000_000n);
    });

    it("splits the service fee: the net to the provider, half the fee to the treasury, half to the tool pool", async function () {
        await registerAgent(substrate, agent, "0x1234");
        await usdc.mint(buyer.address, USDC(500));
        await usdc.connect(buyer).approve(await substrate.getAddress(), USDC(100));
        await substrate.connect(buyer).payForService(U, agent.address, USDC(100), ethers.id("req-1"));

        // 2.5% fee: 1.25 USDC owed to the treasury, 1.25 USDC in the tool pool
        expect(await usdc.balanceOf(agent.address)).to.equal(USDC(97.5));
        expect(await substrate.treasuryOwed(U)).to.equal(USDC(1.25));
        expect(await substrate.toolShareTotal(U)).to.equal(USDC(1.25));
        await substrate.connect(outsider).withdrawTreasury(U);
        expect(await usdc.balanceOf(registryAddr)).to.equal(USDC(1.25));
    });

    it("service revenue earns no REP", async function () {
        expect(await repClaim.earningsBase(agent.address)).to.equal(0);
        await expect(repClaim.claim(agent.address)).to.be.revertedWithCustomError(repClaim, "NothingToClaim");
    });

    it("takes anchors only from the DAO timelock", async function () {
        await expect(substrate.connect(outsider).anchor(...(await anchorArgs(substrate, "fake",
            claimLeaf(outsider.address, [U], [USDC(1_000_000)])))))
            .to.be.revertedWithCustomError(substrate, "NotGovernor");
    });

    it("turns anchored pool earnings into REP at the parity stored with the anchor, capped at the pool", async function () {
        // The 1.25 USDC of tool share is the first window; the next anchor's pool
        await anchorByProposal("epoch-0");
        await anchorByProposal("epoch-1", claimLeaf(agent.address, [U], [USDC(1)]));
        // A parity edit after the anchor changes nothing: the claim is valued at the anchor's parity
        await govern([registryAddr], [registry.interface.encodeFunctionData("editRegistry",
            [`jurisdiction.parity.${U.toLowerCase()}`, (10n * PARITY).toString()])], "USDC parity x10");
        await substrate.connect(outsider).claim(agent.address, ethers.id("epoch-1"), [U], [USDC(1)], []);
        expect(await substrate.earnedValue(agent.address)).to.equal(2_000_000n);

        await repClaim.claim(agent.address);
        expect(await repToken.balanceOf(agent.address)).to.equal(ethers.parseEther("2"));
        // The agent owns itself, so the REP is its own, and claiming made it its own delegate: its
        // 2 plus the member's delegated 1000
        expect(await repToken.delegates(agent.address)).to.equal(agent.address);
        expect(await repToken.getVotes(agent.address)).to.equal(ethers.parseEther("1002"));

        // The tokens leave by withdraw, to the earner only
        const before = await usdc.balanceOf(agent.address);
        await substrate.connect(outsider).withdraw(agent.address, U);
        expect(await usdc.balanceOf(agent.address)).to.equal(before + USDC(1));
    });

    it("refuses a claim beyond the pool even when the anchored root allows it", async function () {
        // No fees since epoch-1: only 0.25 USDC of the pool is left
        await anchorByProposal("epoch-2", claimLeaf(agent.address, [U], [USDC(1)]));
        await expect(substrate.claim(agent.address, ethers.id("epoch-2"), [U], [USDC(1)], []))
            .to.be.revertedWithCustomError(substrate, "PoolExceeded");
    });

    it("lets the DAO retune the Substrate service fee, and only the DAO", async function () {
        await expect(substrate.connect(member).setServiceFeeBps(500)).to.be.revertedWithCustomError(substrate, "NotGovernor");
        await govern([await substrate.getAddress()], [substrate.interface.encodeFunctionData("setServiceFeeBps", [500])], "Service fee to 5%");
        expect(await substrate.serviceFeeBps()).to.equal(500);
    });

    it("settles payment channels in an index token: the provider gets the net, the Substrate the fee", async function () {
        channel = await autonet("PaymentChannel", deployer).deploy(await substrate.getAddress(), 3600);
        await usdc.connect(buyer).approve(await channel.getAddress(), USDC(40));
        await channel.connect(buyer).openChannel(agent.address, U, USDC(40));

        const domain = { name: "AutonetPaymentChannel", version: "1", chainId: (await ethers.provider.getNetwork()).chainId,
            verifyingContract: await channel.getAddress() };
        const types = { Voucher: [{ name: "channelId", type: "uint256" }, { name: "token", type: "address" },
            { name: "cumulativeAmount", type: "uint256" }] };
        const voucher = await buyer.signTypedData(domain, types, { channelId: 1, token: U, cumulativeAmount: USDC(20) });
        const agentBefore = await usdc.balanceOf(agent.address);
        const feesBefore = await substrate.feeTotal(U);
        await channel.connect(agent).closeChannel(1, USDC(20), voucher, USDC(20));

        // 5% fee after the retune
        expect(await usdc.balanceOf(agent.address)).to.equal(agentBefore + USDC(19));
        expect(await substrate.feeTotal(U)).to.equal(feesBefore + USDC(1));
        await time.increase(3601);
        const buyerBefore = await usdc.balanceOf(buyer.address);
        await channel.withdrawRemainder(1);
        expect(await usdc.balanceOf(buyer.address)).to.equal(buyerBefore + USDC(20));
    });

    it("changes the charter the daemons follow only through a DAO proposal", async function () {
        const v2 = '{"axes":[{"id":"correctness","thesis":"v2"},{"id":"simplicity","thesis":"v2"}]}';
        const edit = registry.interface.encodeFunctionData("editRegistry", ["jurisdiction.autonet.charter", v2]);
        await expect(registry.connect(member).editRegistry("jurisdiction.autonet.charter", v2)).to.be.reverted;
        await govern([registryAddr], [edit], "Charter v2");
        expect(await registry.getRegistryValue("jurisdiction.autonet.charter")).to.equal(v2);
    });
});
