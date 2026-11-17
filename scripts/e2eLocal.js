// End-to-end smoke run against a live node: deploys the jurisdiction suite, creates an
// economy DAO through the JurisdictionFactory (economy module attached at origination),
// runs native and 6-decimal ERC20 projects (with immediate release, paid when nobody disputes), and checks REP
// claims and treasury fees.
//
//   npx hardhat node
//   npx hardhat run scripts/e2eLocal.js --network localhost
const { ethers, network } = require("hardhat");
const { deployJurisdictionSuite, encodeInstallData } = require("./lib/modules");

const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const PLATFORM_FEE_BPS = 100n;
const AUTHOR_FEE_BPS = 100n;
const ARB_FEE_BPS = 500n;

// Same encoding werule's ValueIndexItem.toRegistryValue writes: parity * 10^(36 - decimals)
const parityValue = (parity, decimals) => (BigInt(Math.round(parity * 1e8)) * 10n ** BigInt(36 - decimals)) / 10n ** 8n;

function check(label, actual, expected) {
    const ok = actual === expected;
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}: ${actual}${ok ? "" : ` (expected ${expected})`}`);
    if (!ok) process.exitCode = 1;
}

async function deploy(name, ...args) {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    return c;
}

// Cooling-off is at least the jurisdiction's proposal lifecycle; fast-forward the node past it
async function passCoolingOff(economy) {
    await network.provider.send("evm_increaseTime", [Number(await economy.coolingOffPeriod()) + 1]);
    await network.provider.send("evm_mine");
}

// The contractor declares the work done, nobody disputes, and the dispute window passes
async function releaseUndisputed(project, contractor) {
    await (await project.connect(contractor).declareDone()).wait();
    await network.provider.send("evm_increaseTime", [Number((await project.terms()).disputeWindow) + 1]);
    await network.provider.send("evm_mine");
    await (await project.closeReview()).wait();
}

const DURATION = 30 * 24 * 60 * 60; // the contractor's time, from signing, to declare the work done

const eventArgs = (receipt, name) => receipt.logs.find(l => l.eventName === name).args;
const wait = async (txPromise) => (await txPromise).wait();

async function main() {
    const [deployer, backer, contractor, arbiter] = await ethers.getSigners();

    const suite = await deployJurisdictionSuite(ethers, deployer);
    const usdc = await deploy("TestERC20", "Test USDC", "USDC", 6, 10n ** 12n);
    const usdcAddr = await usdc.getAddress();

    // --- Economy DAO: deployCore, prepare the economy module, finalize ---
    const factory = suite.jurisdictionFactory;
    const params = {
        name: "E2E", symbol: "E2E", description: "",
        initialMembers: [deployer.address], initialAmounts: [ethers.parseEther("100")],
        votingDelay: 1, votingPeriod: 5, proposalThreshold: 1, quorumFraction: 4, executionDelay: 60,
        supermajorityBps: 0,
    };
    const c = await factory.deployCore.staticCall(params);
    const core = { registry: c.registry, timelock: c.timelock, token: c.token, governor: c.governor };
    await wait(factory.deployCore(params));
    const setup = suite.setups.economy;
    await wait(setup.prepareInstallation(core, encodeInstallData(ethers, "economy", { params: {
        arbitrationFeeBps: ARB_FEE_BPS, platformFeeBps: PLATFORM_FEE_BPS, authorFeeBps: AUTHOR_FEE_BPS,
        coolingOffPeriod: 60, disputeWindow: 60, projectThreshold: 0, appealPeriod: 120, contestWindow: 60,
    } })));
    const id = await setup.lastPreparedBy(deployer.address);
    const [, prepared] = await setup.installationOf(id);
    await wait(factory.finalize(core, [{ setup: await setup.getAddress(), id }],
        [`jurisdiction.parity.${NATIVE.toLowerCase()}`, `jurisdiction.parity.${usdcAddr.toLowerCase()}`,
            `jurisdiction.economy.parity.${NATIVE.toLowerCase()}`, `jurisdiction.economy.parity.${usdcAddr.toLowerCase()}`],
        [parityValue(1, 18).toString(), parityValue(2, 6).toString(), parityValue(1, 18).toString(), parityValue(2, 6).toString()]));
    const infra = { economy: prepared.module, registry: core.registry, timelock: core.timelock };
    console.log(`Economy ${infra.economy}, registry ${infra.registry}`);

    const economy = await ethers.getContractAt("Economy", infra.economy);
    const repToken = await ethers.getContractAt("RepToken", core.token);
    const repClaim = await ethers.getContractAt("EconomyRepClaim", prepared.helpers[0]);
    check("economy admin can no longer configure", await economy.timelockAddress(), infra.timelock);
    check("cooling-off is at least the fixed minimum", (await economy.coolingOffPeriod()) >= (await economy.minCoolingOffPeriod()), true);

    const fees = (amount) => {
        const platform = amount * PLATFORM_FEE_BPS / 10000n;
        const author = (amount - platform) * AUTHOR_FEE_BPS / 10000n;
        return { platform, author, net: amount - platform - author };
    };

    // --- Native project: 10 ETH, 20% immediate, paid when the dispute window closes ---
    const nAmount = ethers.parseEther("10");
    const nAddr = eventArgs(await (await economy.createProject("native", contractor.address, arbiter.address, "t", "r", "d", DURATION)).wait(), "NewProject").contractAddress;
    const nProject = await ethers.getContractAt("NativeProject", nAddr);
    await (await nProject.connect(backer).sendFundsWithImmediate(2000, { value: nAmount })).wait();
    const nLocked = nAmount * 8000n / 10000n;
    await passCoolingOff(economy);
    await (await nProject.connect(contractor).signContract()).wait();
    await releaseUndisputed(nProject, contractor);
    await (await nProject.connect(contractor).withdrawAsContractor()).wait();
    await (await nProject.connect(backer).withdrawAsContributor()).wait();

    // --- ERC20 project: 1000 USDC, 10% immediate, paid when the dispute window closes ---
    const uAmount = 1000n * 10n ** 6n;
    await (await usdc.transfer(backer.address, uAmount)).wait();
    await (await usdc.transfer(contractor.address, uAmount)).wait();
    const uAddr = eventArgs(await (await economy.createERC20Project("usdc", contractor.address, arbiter.address, "t", "r", "d", usdcAddr, DURATION)).wait(), "NewProject").contractAddress;
    const uProject = await ethers.getContractAt("ERC20Project", uAddr);
    await (await usdc.connect(backer).approve(uAddr, uAmount)).wait();
    await (await uProject.connect(backer).sendFundsWithImmediate(uAmount, 1000)).wait();
    const uLocked = uAmount * 9000n / 10000n;
    await passCoolingOff(economy);
    await (await uProject.connect(contractor).signContract()).wait();
    await releaseUndisputed(uProject, contractor);
    await (await uProject.connect(contractor).withdrawAsContractor()).wait();

    // The USDC backer never withdraws: spending is read from the project once the window has closed

    // --- Checks ---
    const nImm = fees(nAmount - nLocked), nRel = fees(nLocked);
    const uImm = fees(uAmount - uLocked), uRel = fees(uLocked);
    check("treasury native fees", await ethers.provider.getBalance(infra.registry), nImm.platform + nRel.platform);
    check("treasury USDC fees", await usdc.balanceOf(infra.registry), uImm.platform + uRel.platform);

    await (await repClaim.connect(contractor).claim()).wait();
    await (await repClaim.connect(backer).claim()).wait();
    // ETH at 1:1, USDC (6 decimals) at 2:1, both scaled to 18-decimal REP
    const contractorRep = (nImm.net + nRel.net) + (uImm.net + uRel.net) * 2n * 10n ** 12n;
    const backerRep = nAmount + uAmount * 2n * 10n ** 12n;
    check("contractor REP", await repToken.balanceOf(contractor.address), contractorRep);
    check("backer REP", await repToken.balanceOf(backer.address), backerRep);
    console.log(`Contractor ${ethers.formatEther(contractorRep)} REP, backer ${ethers.formatEther(backerRep)} REP`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
