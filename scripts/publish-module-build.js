// Publishes a new build of a module: deploys a fresh setup and creates the next version in its repo
// with the current modules/<name>/ metadata, in the latest release. The signer must own the repo.
//   MODULE=economy CATALOG=0x... [PRIORITY_FEE_GWEI=.. MAX_FEE_GWEI=..] npx hardhat run scripts/publish-module-build.js --network <net>
const { ethers } = require("hardhat");
const { deployAutonetSetup, metadata, dataUri } = require("./lib/modules");
const { applyFees } = require("./lib/fees");

async function main() {
    const name = process.env.MODULE, catalogAddr = process.env.CATALOG;
    if (!name || !catalogAddr) throw new Error("set MODULE and CATALOG");
    const [signer] = await ethers.getSigners();
    await applyFees(ethers, signer); // PRIORITY_FEE_GWEI, MAX_FEE_GWEI (scripts/lib/fees.js)
    const catalog = await ethers.getContractAt("ModuleCatalog", catalogAddr, signer);
    const repo = await ethers.getContractAt("ModuleRepo", await catalog.repoOf(name), signer);
    const latest = await repo.latestVersion();
    const deploy = async (contract, ...args) => {
        const c = await (await ethers.getContractFactory(contract, signer)).deploy(...args);
        return c.waitForDeployment();
    };
    let setup;
    if (name === "economy") {
        // A new build's Economy and REP claim implementations (each installation clones them), and the
        // same project implementations and minimum cooling-off as the build it replaces
        const prev = await ethers.getContractAt("EconomySetup", latest.setup);
        const economyImpl = await deploy("Economy");
        const claimImpl = await deploy("EconomyRepClaim");
        setup = await deploy("EconomySetup", await economyImpl.getAddress(), await claimImpl.getAddress(),
            await prev.nativeProjectImpl(), await prev.erc20ProjectImpl(), await prev.minCoolingOffPeriod());
    } else if (name === "content_court") {
        const courtImpl = await deploy("ContentCourt");
        setup = await deploy("ContentCourtSetup", await courtImpl.getAddress());
    }
    else if (name === "autonet") setup = await deployAutonetSetup(ethers, signer);
    else throw new Error(`unknown module ${name}`);
    const release = latest.release;
    await (await repo.createVersion(release, await setup.getAddress(),
        dataUri(metadata(name, "build")), dataUri(metadata(name, "release")))).wait();
    const v = await repo.latestVersion();
    console.log(`${name} ${v.release}.${v.build}: setup ${v.setup}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
