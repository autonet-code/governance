// The jurisdiction suite: the core factory, the module catalog and processor, and the module setups
// with their published versions (docs/modules.md). Shared by the deploy scripts and the tests.
//
// Module metadata (Aragon OSx format, modules/<name>/{release,build}-metadata.json) is published
// on-chain as data: URIs, so a version needs no external host.
const fs = require("fs");
const path = require("path");
const { record } = require("./verify");

const ROOT = path.join(__dirname, "..", "..");

// ── Autonet implementations ────────────────────────────────────────────────────

// Autonet's contracts come from test/fixtures/autonet (synced by scripts/sync-autonet-artifacts.js):
// each launch's Substrate is an ERC-1967 proxy to the Substrate implementation, and its election,
// service registry and payment channel are clones. Their constructors still set up the instance they
// create, which locks it against initialize; these arguments leave that instance inert (no treasury,
// minter or anchorer it serves). This repo's ToolBond, AutonetVault and AutonetRepClaim lock
// themselves with no arguments.
const DEAD = "0x000000000000000000000000000000000000dEaD";
const AUTONET_IMPLS = [
    ["Substrate", [DEAD, "0x" + "00".repeat(20), DEAD, "0x" + "00".repeat(20), "0x" + "00".repeat(32), "", "", 50, 0]],
    ["ServiceRegistry", [DEAD]],
    ["PaymentChannel", [DEAD, 1]],
    ["AnchorElection", [DEAD, DEAD, DEAD]],
];

function autonetArtifact(name) {
    return require(path.join(ROOT, "test", "fixtures", "autonet", `${name}.json`));
}

/// `track(name, address, args, source)` hears of every contract deployed; source "autonet" marks one
/// compiled in the autonet repo (scripts/lib/verify.js verifies it from its synced build input)
async function deployAutonetSetup(ethers, signer, log = () => {}, track = () => {}) {
    const impls = [];
    for (const [name, args] of AUTONET_IMPLS) {
        const a = autonetArtifact(name);
        const c = await new ethers.ContractFactory(a.abi, a.bytecode, signer).deploy(...args);
        await c.waitForDeployment();
        impls.push(await c.getAddress());
        track(name, impls[impls.length - 1], args, "autonet");
        log(`  ${name} implementation: ${impls[impls.length - 1]}`);
    }
    for (const name of ["ToolBond", "AutonetVault", "AutonetRepClaim"]) {
        const c = await (await ethers.getContractFactory(name, signer)).deploy();
        await c.waitForDeployment();
        impls.push(await c.getAddress());
        track(name, impls[impls.length - 1], []);
        log(`  ${name} implementation: ${impls[impls.length - 1]}`);
    }
    const setup = await (await ethers.getContractFactory("AutonetSetup", signer)).deploy(...impls);
    await setup.waitForDeployment();
    track("AutonetSetup", await setup.getAddress(), impls);
    return setup;
}

// ── Metadata ─────────────────────────────────────────────────────────────────

function metadata(name, kind) {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "modules", name, `${kind}-metadata.json`), "utf8"));
}

function dataUri(obj) {
    return "data:application/json;base64," + Buffer.from(JSON.stringify(obj)).toString("base64");
}

// Solidity JSON ABI input -> ethers param type string
function paramType(input) {
    if (input.type.startsWith("tuple")) {
        return `tuple(${input.components.map((c) => `${paramType(c)} ${c.name}`).join(",")})${input.type.slice(5)}`;
    }
    return input.type;
}

/// The prepareInstallation `data` for module `name`, encoded from its build metadata's inputs.
/// `values` maps input names to values (tuples as objects by component name).
function encodeInstallData(ethers, name, values) {
    const inputs = metadata(name, "build").pluginSetup.prepareInstallation.inputs;
    const toValue = (input, v) => input.type === "tuple"
        ? input.components.map((c) => toValue(c, v[c.name]))
        : v;
    return ethers.AbiCoder.defaultAbiCoder().encode(
        inputs.map(paramType),
        inputs.map((i) => toValue(i, values[i.name])));
}

// ── Suite ────────────────────────────────────────────────────────────────────

const MODULES = ["economy", "content_court", "autonet"];

/// Deploys the core factory, catalog, processor and module setups, and publishes each module's
/// version 1.1 in the catalog. `curator` maintains the repos and the catalog (default: the signer).
/// `minCoolingOff` (seconds) is the cooling-off no Economy can go below: 1 day, 1 minute on a local chain.
/// `s.deployed` lists every contract deployed, with its constructor arguments, for explorer verification.
async function deployJurisdictionSuite(ethers, signer, { log = () => {}, curator, minCoolingOff } = {}) {
    curator = curator ?? signer.address;
    minCoolingOff = minCoolingOff ?? await defaultMinCoolingOff(ethers);
    const s = { deployed: [] };
    const track = (name, address, args, source) => s.deployed.push(record(name, address, args, source));
    const deploy = async (name, ...args) => {
        const c = await (await ethers.getContractFactory(name, signer)).deploy(...args);
        await c.waitForDeployment();
        log(`  ${name}: ${await c.getAddress()}`);
        track(name, await c.getAddress(), args);
        return c;
    };
    // The core's implementations: every DAO's timelock, Registry, token and governor are clones of these
    s.timelockImplementation = await deploy("JurisdictionTimelock");
    s.registryImplementation = await deploy("Registry");
    s.tokenImplementation = await deploy("RepToken");
    s.governorImplementation = await deploy("HomebaseDAO");
    s.nativeProject = await deploy("NativeProject");
    s.erc20Project = await deploy("ERC20Project");
    // The signer publishes the first versions, then hands the catalog and repos to the curator
    s.catalog = await deploy("ModuleCatalog", signer.address);
    s.processor = await deploy("ModuleProcessor", await s.catalog.getAddress());
    s.jurisdictionFactory = await deploy("JurisdictionFactory",
        await s.timelockImplementation.getAddress(), await s.registryImplementation.getAddress(),
        await s.tokenImplementation.getAddress(), await s.governorImplementation.getAddress(),
        await s.processor.getAddress());

    s.setups = {
        economy: await deploy("EconomySetup", await (await deploy("Economy")).getAddress(),
            await (await deploy("EconomyRepClaim")).getAddress(),
            await s.nativeProject.getAddress(), await s.erc20Project.getAddress(), minCoolingOff),
        content_court: await deploy("ContentCourtSetup", await (await deploy("ContentCourt")).getAddress()),
        autonet: await deployAutonetSetup(ethers, signer, log, track),
    };
    log(`  AutonetSetup: ${await s.setups.autonet.getAddress()}`);
    s.repos = {};
    for (const name of MODULES) {
        const repo = await deploy("ModuleRepo", name, signer.address);
        await (await repo.createVersion(1, await s.setups[name].getAddress(),
            dataUri(metadata(name, "build")), dataUri(metadata(name, "release")))).wait();
        await (await s.catalog.register(await repo.getAddress())).wait();
        if (curator !== signer.address) await (await repo.transferOwnership(curator)).wait();
        s.repos[name] = repo;
    }
    if (curator !== signer.address) await (await s.catalog.transferOwnership(curator)).wait();
    return s;
}

async function defaultMinCoolingOff(ethers) {
    const { chainId } = await ethers.provider.getNetwork();
    return chainId === 31337n ? 60 : 86400;
}

module.exports = {
    AUTONET_IMPLS, MODULES, autonetArtifact, deployAutonetSetup,
    metadata, dataUri, paramType, encodeInstallData, deployJurisdictionSuite, defaultMinCoolingOff,
};
