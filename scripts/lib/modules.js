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
// create, which locks it against initialize; these arguments leave that instance inert (no treasury
// or anchorer it serves). This repo's ToolBond and AutonetRepClaim lock themselves with no arguments.
const DEAD = "0x000000000000000000000000000000000000dEaD";
const AUTONET_IMPLS = [
    // treasury, governor, anchorer, registry (where the value index lives), service fee, treasury share
    ["Substrate", ["0x" + "00".repeat(20), DEAD, "0x" + "00".repeat(20), DEAD, 50, 0]],
    ["ServiceRegistry", [DEAD]],
    ["PaymentChannel", [DEAD, 1]],
    ["AnchorElection", [DEAD, DEAD, DEAD]],
];

function autonetArtifact(name) {
    return require(path.join(ROOT, "test", "fixtures", "autonet", `${name}.json`));
}

/// `step(key, name, args, factory, source)` deploys one contract (the suite passes its resumable step);
/// source "autonet" marks one compiled in the autonet repo (scripts/lib/verify.js verifies it from its
/// synced build input). Without a step, each contract is deployed plainly.
async function deployAutonetSetup(ethers, signer, log = () => {}, step) {
    step = step ?? (async (key, name, args, factory) => {
        const c = await factory.deploy(...args);
        await c.waitForDeployment();
        return c;
    });
    const impls = [];
    for (const [name, args] of AUTONET_IMPLS) {
        const a = autonetArtifact(name);
        const c = await step(`autonet.${name}`, name, args, new ethers.ContractFactory(a.abi, a.bytecode, signer), "autonet");
        impls.push(await c.getAddress());
    }
    for (const name of ["ToolBond", "AutonetRepClaim"]) {
        const c = await step(`autonet.${name}`, name, [], await ethers.getContractFactory(name, signer));
        impls.push(await c.getAddress());
    }
    return step("autonet.AutonetSetup", "AutonetSetup", impls, await ethers.getContractFactory("AutonetSetup", signer));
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

/// A record of a suite deploy in progress, so a rerun after a failure deploys only what is missing.
/// Each contract is written down with the address its nonce gives it before it is sent, and counts as
/// deployed when there is code at that address; the catalog's and repos' state is read from the chain.
/// A resumed run first waits until none of the deployer's transactions is pending.
/// Kept by the deploy script beside its output and deleted when the suite is complete.
function openJournal(file, { chainId, deployer }) {
    let j = { chainId: chainId.toString(), deployer, steps: {} };
    if (file && fs.existsSync(file)) {
        j = JSON.parse(fs.readFileSync(file, "utf8"));
        if (j.chainId !== chainId.toString() || j.deployer.toLowerCase() !== deployer.toLowerCase()) {
            throw new Error(`${file} belongs to chain ${j.chainId} and deployer ${j.deployer}: remove it or use that deployer`);
        }
    }
    const save = () => { if (file) fs.writeFileSync(file, JSON.stringify(j, null, 2)); };
    return { steps: j.steps, save, resumed: Object.keys(j.steps).length > 0 };
}

/// Deploys the core factory, catalog, processor and module setups, and publishes each module's
/// version 1.1 in the catalog. `curator` maintains the repos and the catalog (default: the signer).
/// `minCoolingOff` (seconds) is the cooling-off no Economy can go below: 1 day, 1 minute on a local chain.
/// `modules` lists the modules to publish (default all of MODULES; none leaves an empty catalog, to
/// which the curator can add modules later). The project implementations belong to the economy
/// module and are deployed only with it. `journal` is a file that makes the
/// deploy resumable (see openJournal); without one every contract is deployed fresh.
/// `s.deployed` lists every contract deployed, with its constructor arguments, for explorer verification.
async function deployJurisdictionSuite(ethers, signer, { log = () => {}, curator, minCoolingOff, modules = MODULES, journal } = {}) {
    curator = curator ?? signer.address;
    minCoolingOff = minCoolingOff ?? await defaultMinCoolingOff(ethers);
    const { chainId } = await ethers.provider.getNetwork();
    const jr = openJournal(journal, { chainId, deployer: signer.address });
    if (jr.resumed) {
        log(`  Resuming from ${journal}`);
        // A transaction of the killed run still in the mempool would land after its contract was sent again
        for (let i = 0; ; i++) {
            const pending = await ethers.provider.getTransactionCount(signer.address, "pending");
            const latest = await ethers.provider.getTransactionCount(signer.address, "latest");
            if (pending <= latest) break;
            if (i % 6 === 0) log(`  Waiting for ${pending - latest} pending transaction(s) from ${signer.address}`);
            await new Promise((r) => setTimeout(r, 5000));
        }
    }
    const s = { deployed: [], modules };
    const track = (name, address, args, source) => s.deployed.push(record(name, address, args, source));
    const hasCode = async (a) => (await ethers.provider.getCode(a)) !== "0x";
    // One contract: reused when the journal names an address with code, else sent from the next nonce
    const step = async (key, name, args, factory, source) => {
        const known = jr.steps[key];
        if (known && await hasCode(known.address)) {
            log(`  ${name}: ${known.address} (already deployed)`);
            track(name, known.address, known.args, source);
            return factory.attach(known.address);
        }
        const nonce = await ethers.provider.getTransactionCount(signer.address, "pending");
        const address = ethers.getCreateAddress({ from: signer.address, nonce });
        jr.steps[key] = { name, address, args: record(name, address, args).args };
        jr.save();
        const c = await factory.deploy(...args, { nonce });
        await c.waitForDeployment();
        log(`  ${name}: ${address}`);
        track(name, address, args, source);
        return c;
    };
    const deploy = async (key, name, ...args) => step(key, name, args, await ethers.getContractFactory(name, signer));
    // The core's implementations: every DAO's timelock, Registry, token and governor are clones of these
    s.timelockImplementation = await deploy("timelock", "JurisdictionTimelock");
    s.registryImplementation = await deploy("registry", "Registry");
    s.tokenImplementation = await deploy("token", "RepToken");
    s.governorImplementation = await deploy("governor", "HomebaseDAO");
    if (modules.includes("economy")) {
        s.nativeProject = await deploy("nativeProject", "NativeProject");
        s.erc20Project = await deploy("erc20Project", "ERC20Project");
    }
    // The signer publishes the first versions, then hands the catalog and repos to the curator
    s.catalog = await deploy("catalog", "ModuleCatalog", signer.address);
    s.processor = await deploy("processor", "ModuleProcessor", await s.catalog.getAddress());
    s.jurisdictionFactory = await deploy("factory", "JurisdictionFactory",
        await s.timelockImplementation.getAddress(), await s.registryImplementation.getAddress(),
        await s.tokenImplementation.getAddress(), await s.governorImplementation.getAddress(),
        await s.processor.getAddress());

    const setups = {
        economy: async () => deploy("economy.setup", "EconomySetup",
            await (await deploy("economy.impl", "Economy")).getAddress(),
            await (await deploy("economy.repClaim", "EconomyRepClaim")).getAddress(),
            await s.nativeProject.getAddress(), await s.erc20Project.getAddress(), minCoolingOff),
        content_court: async () => deploy("content_court.setup", "ContentCourtSetup",
            await (await deploy("content_court.impl", "ContentCourt")).getAddress()),
        autonet: async () => deployAutonetSetup(ethers, signer, log, step),
    };
    s.setups = {};
    for (const name of modules) {
        if (!setups[name]) throw new Error(`unknown module ${name}`);
        s.setups[name] = await setups[name]();
    }
    // Each published once: the version and the catalog entry are read from the chain, so a rerun skips them
    s.repos = {};
    for (const name of modules) {
        const repo = await deploy(`${name}.repo`, "ModuleRepo", name, signer.address);
        const setup = await s.setups[name].getAddress();
        if (!(await repo.isPublished(setup))) {
            const build = dataUri(metadata(name, "build")), release = dataUri(metadata(name, "release"));
            // Hedera mainnet's relay fails to estimate this call (FAIL_INVALID); HEDERA_VERSION_GAS=1 passes a
            // limit from the metadata size (about 1,400 gas a byte there: economy's 4.5 KB took 6.0-6.5M)
            const opts = process.env.HEDERA_VERSION_GAS === "1"
                ? { gasLimit: (build.length + release.length) * 1450 + 400000 } : {};
            await (await repo.createVersion(1, setup, build, release, opts)).wait();
            log(`  ${name}: version 1.1 published`);
        }
        if ((await s.catalog.repoOf(name)) !== await repo.getAddress()) await (await s.catalog.register(await repo.getAddress())).wait();
        if (curator !== signer.address && (await repo.owner()) !== curator) await (await repo.transferOwnership(curator)).wait();
        s.repos[name] = repo;
    }
    if (curator !== signer.address && (await s.catalog.owner()) !== curator) await (await s.catalog.transferOwnership(curator)).wait();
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
