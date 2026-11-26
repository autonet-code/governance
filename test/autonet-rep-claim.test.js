const { expect } = require("chai");
const { ethers } = require("hardhat");

const { autonet, claimLeaf, payForService, submitAnchor, registerAgent } = require("./helpers/autonet");
const { deployClone, predictClone } = require("./helpers/clones");

// AutonetRepClaim: REP as a pull claim on what a ratified close paid an earner from the tool pools
// (Substrate.earnedValue, 6-decimal value units), minted x1e12 to its household. Hardcoded rate, no
// knob, no admin. Runs against the real Substrate (test/fixtures/autonet) with a 6-decimal USDC in the
// value index at parity 1e30, so 1 USDC claimed is worth one value unit. Pool earnings come from
// single-leaf anchors made by agentA, standing in for the DAO timelock (the Substrate's governor);
// each claim is backed by fees collected in the window before.
describe("AutonetRepClaim", function () {
    let claim, substrate, repToken, registry, usdc, USDC;
    let deployer, timelock, agentA, agentB, stranger, gen1, gen2;

    // Value unit -> REP scaling: one unit (1e6) == 1 whole REP (1e18).
    const REP_PER_VALUE_BASE = 10n ** 12n;
    const ONE = 1_000_000n; // one value unit: 1 USDC at parity 1e30

    let epoch = 0;
    // Pool earnings: collect enough fees to fund the pool, close that window, then anchor a
    // single-leaf root paying (agent, amount of USDC) and claim it
    // `seed` is the leaf's part of the REP floor's top-up (value units), capped at the floor the
    // Substrate stored at the window anchor
    async function earnPool(agent, amount, seed = 0n) {
        // 2.5% fee, all of it to the tool pool (no treasury)
        await payForService(substrate, usdc, deployer, stranger.address, amount * 40n, ethers.id(`fee-${epoch}`));
        await submitAnchor(substrate, agentA, `window-${++epoch}`);
        const id = `epoch-${epoch}`;
        await submitAnchor(substrate, agentA, id, claimLeaf(agent.address, [USDC], [amount], seed));
        // Anyone submits the claim (the daemon's operator key); the pool's tokens and the value go to the leaf's earner
        await substrate.connect(stranger).claim(agent.address, ethers.id(id), [USDC], [amount], seed, []);
    }
    // Service revenue: the deployer pays the agent, which receives the net
    async function earnService(agent, gross) {
        await payForService(substrate, usdc, deployer, agent.address, gross, ethers.id(`req-${epoch++}`));
    }

    async function deployRepToken() {
        registry = await deployClone("Registry", timelock.address, deployer.address);
        // No initial members.
        return deployClone("RepToken", 
            "Jurisdiction Token", "JUR",
            await registry.getAddress(), timelock.address,
            [], []
        );
    }

    // Deploy an AutonetRepClaim clone, granting it minter rights BEFORE it is
    // initialized so any genesis mint in initialize can succeed. We predict the
    // clone's address and setMinter it first.
    async function deployClaim(genesisHolders, genesisAmounts) {
        const predicted = await predictClone(deployer.address);
        // Grant minter to the predicted address first (timelock-gated in prod;
        // here the timelock signer performs it directly).
        await repToken.connect(timelock).setMinter(predicted, true);
        const c = await deployClone("AutonetRepClaim", 
            await substrate.getAddress(),
            await repToken.getAddress(),
            genesisHolders,
            genesisAmounts
        );
        expect(await c.getAddress()).to.equal(predicted);
        return c;
    }

    beforeEach(async function () {
        [deployer, timelock, agentA, agentB, stranger, gen1, gen2] =
            await ethers.getSigners();

        repToken = await deployRepToken();
        usdc = await ethers.deployContract("MockIndexToken", ["USD Coin", "USDC", 6]);
        USDC = await usdc.getAddress();
        await registry.connect(timelock).editRegistry(`jurisdiction.parity.${USDC.toLowerCase()}`, (10n ** 30n).toString());
        // No treasury (the whole fee is the tool share), agentA as the governor that anchors
        substrate = await autonet("Substrate", deployer).deploy(ethers.ZeroAddress, agentA.address, ethers.ZeroAddress,
            await registry.getAddress(), 250, 5000);
        await registerAgent(substrate, agentA, "0x01");
        await registerAgent(substrate, agentB, "0x02");

        // Default: no genesis seed. setMinter happens inside deployClaim.
        claim = await deployClaim([], []);
    });

    it("wires immutables and exposes the decimal-scaling constant", async function () {
        expect(await claim.substrate()).to.equal(await substrate.getAddress());
        expect(await claim.repToken()).to.equal(await repToken.getAddress());
        expect(await claim.REP_PER_VALUE_BASE()).to.equal(REP_PER_VALUE_BASE);
        expect(await repToken.decimals()).to.equal(18n);
    });

    it("claims pool earnings, scaling value units 1e6 -> REP 1e18 (x1e12)", async function () {
        // The agent earned 5 USDC from the pool: 5 value units.
        await earnPool(agentA, 5n * ONE);
        // The claim paid the pool's USDC to the agent in the same transaction
        expect(await usdc.balanceOf(agentA.address)).to.equal(5n * ONE);
        expect(await substrate.owed(agentA.address, USDC)).to.equal(0);

        const expectedRep = 5n * ONE * REP_PER_VALUE_BASE; // == 5e18
        expect(await claim.claimable(agentA.address)).to.equal(expectedRep);

        await expect(claim.claim(agentA.address))
            .to.emit(claim, "RepClaimed")
            .withArgs(agentA.address, agentA.address, 5n * ONE, expectedRep);

        expect(await repToken.balanceOf(agentA.address)).to.equal(expectedRep);
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("5"));
        expect(await claim.claimedEarnings(agentA.address)).to.equal(5n * ONE);
    });

    it("service revenue earns no REP, only tool-pool earnings do", async function () {
        await earnPool(agentA, 3n * ONE);
        await earnService(agentA, 8n * ONE); // money and a record of service, but no voice
        expect(await claim.earningsBase(agentA.address)).to.equal(3n * ONE);
        await claim.claim(agentA.address);
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("3"));
        await earnService(agentA, 8n * ONE);
        await expect(claim.claim(agentA.address)).to.be.revertedWithCustomError(claim, "NothingToClaim");
    });

    it("the REP floor: a close's seed is minted with the fee earnings, never more than the floor per epoch", async function () {
        // 10 REP floor, constitutional in the DAO; the Substrate stores it in value units at each anchor
        await registry.connect(timelock).editRegistry("jurisdiction.autonet.rep_floor", ethers.parseEther("10").toString());
        // 2 units of fees, so the close seeds 8 to reach the floor
        await earnPool(agentA, 2n * ONE, 8n * ONE);
        expect(await substrate.seededValue(agentA.address)).to.equal(8n * ONE);
        await claim.claim(agentA.address);
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("10"));
        // A leaf seeding past the floor (a bad anchor) is cut to it
        await earnPool(agentB, 1n * ONE, 50n * ONE);
        expect(await substrate.seededValue(agentB.address)).to.equal(10n * ONE);
        await claim.claim(agentB.address);
        expect(await repToken.balanceOf(agentB.address)).to.equal(ethers.parseEther("11"));
    });

    it("scales fractional earnings exactly (no truncation)", async function () {
        // 0.5 unit = 500_000 -> 0.5e18 REP.
        await earnPool(agentA, 500_000n);
        await claim.claim(agentA.address);
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("0.5"));
    });

    it("watermark idempotency: a second claim with no new earnings mints nothing", async function () {
        await earnPool(agentA, 4n * ONE);
        await claim.claim(agentA.address);
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("4"));

        // No new earnings -> claimable zero, claim reverts.
        expect(await claim.claimable(agentA.address)).to.equal(0);
        await expect(claim.claim(agentA.address))
            .to.be.revertedWithCustomError(claim, "NothingToClaim");
        // Balance unchanged.
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("4"));
    });

    it("earnings added between claims mint exactly the delta", async function () {
        await earnPool(agentA, 2n * ONE);
        await claim.claim(agentA.address);
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("2"));

        // +3 and +1 from the pool = +4 units
        await earnPool(agentA, 3n * ONE);
        await earnPool(agentA, 1n * ONE);

        await expect(claim.claim(agentA.address))
            .to.emit(claim, "RepClaimed")
            .withArgs(agentA.address, agentA.address, 4n * ONE, 4n * ONE * REP_PER_VALUE_BASE);
        // Total REP now 2 + 4 = 6.
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("6"));
        expect(await claim.claimedEarnings(agentA.address)).to.equal(6n * ONE);
    });

    it("permissionless trigger: anyone claims FOR an agent, REP mints to the agent", async function () {
        await earnPool(agentA, 9n * ONE);
        // stranger triggers; REP mints to agentA, not stranger.
        await claim.connect(stranger).claim(agentA.address);
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("9"));
        expect(await repToken.balanceOf(stranger.address)).to.equal(0);
    });

    it("agents claim independently (separate watermarks)", async function () {
        await earnPool(agentA, 11n * ONE);
        await earnPool(agentB, 22n * ONE);
        await claim.claim(agentA.address);
        await claim.claim(agentB.address);
        expect(await repToken.balanceOf(agentA.address)).to.equal(ethers.parseEther("11"));
        expect(await repToken.balanceOf(agentB.address)).to.equal(ethers.parseEther("22"));
    });

    it("pure spenders/buyers (no earnings) claim NOTHING", async function () {
        // agentB never appears in either earnings ledger.
        expect(await claim.claimable(agentB.address)).to.equal(0);
        await expect(claim.claim(agentB.address))
            .to.be.revertedWithCustomError(claim, "NothingToClaim");
    });

    it("claiming makes the agent its own delegate, but keeps a delegate it already chose", async function () {
        await earnPool(agentA, 2n * ONE);
        await claim.claim(agentA.address);
        expect(await repToken.delegates(agentA.address)).to.equal(agentA.address);
        expect(await repToken.getVotes(agentA.address)).to.equal(ethers.parseEther("2"));

        await repToken.connect(agentB).delegate(agentA.address);
        await earnPool(agentB, 3n * ONE);
        await claim.claim(agentB.address);
        expect(await repToken.delegates(agentB.address)).to.equal(agentA.address);
        expect(await repToken.getVotes(agentA.address)).to.equal(ethers.parseEther("5"));
    });

    it("only the admin or a minter can mintDelegated", async function () {
        await expect(repToken.connect(stranger).mintDelegated(stranger.address, 1))
            .to.be.revertedWith("RepToken: Not authorized to mint");
    });

    it("service revenue paid to an address that is not a registered agent never becomes REP", async function () {
        // e.g. revenue paid to a contract or a plain wallet
        await earnService(stranger, 10n * ONE);
        expect(await usdc.balanceOf(stranger.address)).to.be.gt(0);
        expect(await claim.claimable(stranger.address)).to.equal(0);
        await expect(claim.claim(stranger.address)).to.be.revertedWithCustomError(claim, "NothingToClaim");
    });

    it("a household owner wallet, not an agent, claims the tool-pool earnings a close names it for", async function () {
        expect(await substrate.isRegistered(gen1.address)).to.equal(false);
        await earnPool(gen1, 6n * ONE);
        expect(await claim.recipientOf(gen1.address)).to.equal(gen1.address);
        await expect(claim.claim(gen1.address))
            .to.emit(claim, "RepClaimed")
            .withArgs(gen1.address, gen1.address, 6n * ONE, ethers.parseEther("6"));
        expect(await repToken.getVotes(gen1.address)).to.equal(ethers.parseEther("6"));
        // The owner hands its votes to its daemon's operator key, and later claims keep that choice
        await repToken.connect(gen1).delegate(agentA.address);
        await earnPool(gen1, 1n * ONE);
        await claim.claim(gen1.address);
        expect(await repToken.getVotes(agentA.address)).to.equal(ethers.parseEther("7"));
    });

    it("tool-pool earnings of an agent mint to its owner wallet, also after the agent is revoked", async function () {
        const [, , , , , , , serving] = await ethers.getSigners();
        await registerAgent(substrate, serving, "0x03", gen2);
        await earnPool(serving, 4n * ONE);
        expect(await claim.recipientOf(serving.address)).to.equal(gen2.address);
        await claim.claim(serving.address);
        expect(await repToken.balanceOf(gen2.address)).to.equal(ethers.parseEther("4"));

        // Revoked: the key gets no governance weight, the household still gets the work's REP
        await earnPool(serving, 2n * ONE);
        await substrate.connect(gen2).revokeAgent(serving.address, "0x");
        expect(await substrate.isLive(serving.address)).to.equal(false);
        await expect(claim.claim(serving.address))
            .to.emit(claim, "RepClaimed")
            .withArgs(serving.address, gen2.address, 2n * ONE, ethers.parseEther("2"));
        expect(await repToken.balanceOf(serving.address)).to.equal(0);
        expect(await repToken.balanceOf(gen2.address)).to.equal(ethers.parseEther("6"));
    });

    it("reverts a claim for the zero agent", async function () {
        await expect(claim.claim(ethers.ZeroAddress))
            .to.be.revertedWithCustomError(claim, "ZeroAddress");
    });

    it("mints the genesis REP seed at deploy (visible on-chain)", async function () {
        const holders = [gen1.address, gen2.address];
        const amounts = [ethers.parseEther("1000"), ethers.parseEther("500")];
        const seeded = await deployClaim(holders, amounts);
        expect(await seeded.getAddress()).to.properAddress;
        expect(await repToken.balanceOf(gen1.address)).to.equal(ethers.parseEther("1000"));
        expect(await repToken.balanceOf(gen2.address)).to.equal(ethers.parseEther("500"));
    });

    it("genesis: rejects length mismatch and zero holder", async function () {
        const Claim = await ethers.getContractFactory("AutonetRepClaim");
        await expect(
            deployClone("AutonetRepClaim", 
                await substrate.getAddress(), await repToken.getAddress(),
                [gen1.address], [ethers.parseEther("1"), ethers.parseEther("2")]
            )
        ).to.be.revertedWithCustomError(Claim, "LengthMismatch");

        // Zero holder: must grant minter to predicted addr first so we reach the
        // initializer loop (not the minter gate).
        const predicted = await predictClone(deployer.address);
        await repToken.connect(timelock).setMinter(predicted, true);
        await expect(
            deployClone("AutonetRepClaim", 
                await substrate.getAddress(), await repToken.getAddress(),
                [ethers.ZeroAddress], [ethers.parseEther("1")]
            )
        ).to.be.revertedWithCustomError(Claim, "ZeroAddress");
    });

    it("unauthorized-mint impossible without a minter grant", async function () {
        // Deploy a claim WITHOUT granting minter rights (empty genesis so the
        // constructor doesn't need to mint), then a claim() must revert on the
        // RepToken minter gate.
        const ungranted = await deployClone("AutonetRepClaim", 
            await substrate.getAddress(), await repToken.getAddress(), [], []
        );
        await earnPool(agentA, 3n * ONE);
        await expect(ungranted.claim(agentA.address))
            .to.be.revertedWith("RepToken: Not authorized to mint");
        expect(await repToken.balanceOf(agentA.address)).to.equal(0);
    });
});
