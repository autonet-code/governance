// Deploy the jurisdiction suite to a mainnet (Ethereum: mainnet, 1; Polygon: polygon, 137; Arbitrum One:
// arbitrum, 42161; Etherlink: etherlink, 42793), to Etherlink Shadownet (ets, chainId 127823), Base Sepolia
// (baseSepolia, 84532), Ethereum Sepolia (sepolia, 11155111) or a local node (31337):
// JurisdictionFactory and the core implementations it clones, the project implementations, the module catalog and
// processor, and the module setups (economy, content_court, autonet) with version 1.1 of each
// published in the catalog (docs/modules.md). Everything is fresh; sequential nonces from one key.
// On a mainnet only the core is deployed (the factory, the implementations it clones, the catalog
// and the processor): the catalog starts empty and the curator publishes modules in it later.
// SUITE_MODULES picks the modules on any network: a comma-separated list, or "none".
//
// Firestore fields (contracts/<network>):
//   jurisdictionFactory  the core factory (the indexer watches its NewDaoCreated)
//   moduleCatalog        modules, versions and metadata (werule lists modules from it)
//   moduleProcessor      builds attach/detach proposals
//   nativeProject, erc20Project   project implementations (the economy setup also holds them; only
//                                 with the economy module)
//
// Writes deployments/<ethereum|polygon|arbitrum|etherlink|etherlink-shadownet|base-sepolia|sepolia|localhost>-jurisdiction.json, and merges the addresses into
// the werule indexer's network file deployments/networks/<Name>.json (scripts/lib/network-file.js),
// with fromBlock = the block this deploy started at, and publishes that file to R2 (real networks only;
// see scripts/lib/network-file.js for the keys).
//   npx hardhat run scripts/deploy-jurisdiction-suite.js --network ets
//   npx hardhat run scripts/deploy-jurisdiction-suite.js --network baseSepolia
//   npx hardhat run scripts/deploy-jurisdiction-suite.js --network sepolia
//   npx hardhat run scripts/deploy-jurisdiction-suite.js --network mainnet    (or polygon, arbitrum, etherlink)
// CURATOR (optional): address that maintains the catalog and repos; default the deployer.
// Then verifies every contract on the chain's explorers (scripts/lib/verify.js; VERIFY=0 skips it,
// and scripts/verify-suite.js retries from the deployments file).
const hre = require("hardhat");
const { ethers } = hre;
const { applyFees } = require("./lib/fees");
const fs = require("fs");
const path = require("path");
const { deployJurisdictionSuite, MODULES } = require("./lib/modules");
const { writeNetworkFile, publishNetworkFile } = require("./lib/network-file");
const { verifyAll } = require("./lib/verify");

async function main() {
  const [deployer] = await ethers.getSigners();
  await applyFees(ethers, deployer); // PRIORITY_FEE_GWEI, MAX_FEE_GWEI (scripts/lib/fees.js)
  const net = await ethers.provider.getNetwork();
  const NAMES = { 1: "Ethereum", 137: "Polygon", 42161: "Arbitrum", 42793: "Etherlink",
                  127823: "Etherlink-Shadownet", 84532: "Base-Sepolia", 11155111: "Sepolia", 296: "Hedera-Testnet", 295: "Hedera",
                  31337: "localhost" };
  const MAINNETS = [1n, 137n, 42161n, 42793n];
  const local = net.chainId === 31337n;
  const netName = NAMES[Number(net.chainId)];
  if (!netName) {
    throw new Error(`Wrong network: expected chainId ${Object.keys(NAMES).join(", ")}, got ${net.chainId}`);
  }
  console.log(`Jurisdiction suite on chain ${net.chainId}, deployer ${deployer.address}`);
  console.log(`Balance: ${ethers.formatEther(await ethers.provider.getBalance(deployer.address))}\n`);

  // A mainnet gets the core alone for now (modules are published there later); SUITE_MODULES overrides
  const picked = (process.env.SUITE_MODULES || "").trim();
  const modules = picked === "none" ? [] : picked ? picked.split(",").map((m) => m.trim()).filter(Boolean)
    : MAINNETS.includes(net.chainId) ? [] : MODULES;
  console.log(`Modules: ${modules.join(", ") || "none (core only)"}`);
  const file = path.join(__dirname, "..", "deployments", `${netName.toLowerCase()}-jurisdiction.json`);
  // A failed deploy resumes from here on the next run (scripts/lib/modules.js openJournal); FRESH=1 starts over
  const journal = file.replace(/\.json$/, ".partial.json");
  if (process.env.FRESH === "1" && fs.existsSync(journal)) fs.unlinkSync(journal);
  const fromBlock = fs.existsSync(journal) && JSON.parse(fs.readFileSync(journal, "utf8")).fromBlock
    || (await ethers.provider.getBlockNumber()) + 1;
  if (!fs.existsSync(journal)) {
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, JSON.stringify({ chainId: net.chainId.toString(), deployer: deployer.address, fromBlock, steps: {} }, null, 2));
  }
  const s = await deployJurisdictionSuite(ethers, deployer, { log: console.log, curator: process.env.CURATOR || undefined, modules, journal });
  const addr = (c) => c.getAddress();
  const out = {
    network: netName,
    chainId: Number(net.chainId),
    deployer: deployer.address,
    timestamp: new Date().toISOString(),
    firestoreFields: {
      jurisdictionFactory: await addr(s.jurisdictionFactory),
      moduleCatalog: await addr(s.catalog),
      moduleProcessor: await addr(s.processor),
      ...(s.nativeProject ? { nativeProject: await addr(s.nativeProject), erc20Project: await addr(s.erc20Project) } : {}),
    },
    factories: {
      timelockImplementation: await addr(s.timelockImplementation),
      registryImplementation: await addr(s.registryImplementation),
      tokenImplementation: await addr(s.tokenImplementation),
      governorImplementation: await addr(s.governorImplementation),
    },
    modules: {},
    // Every contract deployed, with its constructor arguments (scripts/verify-suite.js)
    contracts: s.deployed,
  };
  for (const name of modules) {
    out.modules[name] = { setup: await addr(s.setups[name]), repo: await addr(s.repos[name]), version: "1.1" };
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log("\nFirestore fields:");
  for (const [k, v] of Object.entries(out.firestoreFields)) console.log(`  ${k.padEnd(20)} ${v}`);
  console.log(`Saved ${file}`);
  const netFile = writeNetworkFile({
    chainId: net.chainId, hardhatUrl: hre.network.config.url, fromBlock,
    fields: { ...out.firestoreFields, ...out.factories,
              ...Object.fromEntries(modules.map((m) => [`${m}Setup`, out.modules[m].setup])) },
  });
  console.log(`Network file ${netFile}`);
  fs.unlinkSync(journal); // the suite is complete
  publishNetworkFile(netFile);
  if (!local && process.env.VERIFY !== "0") await verifyAll(hre, out.contracts);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
