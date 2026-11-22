// Explorer verification: every contract the suite deploys is verified once, on each explorer that
// serves its chain. A DAO's contracts are clones (EIP-1167) of those implementations, and the
// Substrate an ERC-1967 proxy, which Etherscan and Blockscout recognize and show with the
// implementation's verified source, so nothing is verified per DAO.
//
// Etherscan through its V2 API (one key for every chain it serves: config.js ETHERSCAN_API_KEY),
// Blockscout and Sourcify without a key. By default a chain is verified on one explorer: Etherscan
// where it serves the chain, else Blockscout (Etherlink). VERIFY_SERVICES names others
// (etherscan,blockscout,sourcify). Failures are reported, never thrown: a deploy doesn't stop
// because an explorer is slow, and scripts/verify-suite.js retries from the deployments file
// (already verified contracts are skipped).

const fs = require("fs");
const path = require("path");
const { Etherscan } = require("@nomicfoundation/hardhat-verify/etherscan");
const { Blockscout } = require("@nomicfoundation/hardhat-verify/blockscout");
const { Sourcify } = require("@nomicfoundation/hardhat-verify/sourcify");
const { builtinChains: BLOCKSCOUT_BUILTIN } = require("@nomicfoundation/hardhat-verify/internal/blockscout.chain-config");

const AUTONET = path.join(__dirname, "..", "..", "test", "fixtures", "autonet");
const ETHERSCAN = new Set([1, 11155111, 8453, 84532, 137, 42161]);
const BLOCKSCOUT = new Set([1, 11155111, 8453, 84532, 42793, 127823]);
// Explorers index a new contract a little after it lands; these errors mean "not yet", so retry
// (a public explorer API also answers 429 when busy, which the plugin reports as a failed request)
const TRANSIENT = /does not have bytecode|unable to locate|not found|no contract|too many|rate limit|429|failed to send|timeout|timed out|ECONN|ETIMEDOUT|socket|502|503|504/i;

/// One entry for the deployments file: the args as strings, so BigInts survive JSON. `source` "autonet"
/// marks a contract compiled in the autonet repo, verified from test/fixtures/autonet/build.
function record(name, address, args = [], source) {
    const r = { name, address, args: args.map((a) => (typeof a === "bigint" ? a.toString() : a)) };
    if (source) r.source = source;
    return r;
}

async function fullyQualified(hre, name) {
    const a = await hre.artifacts.readArtifact(name);
    return `${a.sourceName}:${a.contractName}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// A contract compiled in the autonet repo: submitted from its synced compiler input and metadata
/// (scripts/sync-autonet-artifacts.js), since this repo compiles it differently or not at all
async function verifyAutonet(hre, chainId, service, c) {
    const b = JSON.parse(fs.readFileSync(path.join(AUTONET, "build", `${c.name}.json`), "utf8"));
    const fqn = `${b.sourceName}:${b.contractName}`;
    if (service === "sourcify") {
        const api = new Sourcify(chainId, hre.config.sourcify.apiUrl, hre.config.sourcify.browserUrl);
        if (await api.isVerified(c.address)) return;
        const files = { "metadata.json": b.metadata };
        for (const [k, v] of Object.entries(b.input.sources)) files[k] = v.content;
        await api.verify(c.address, files);
        return;
    }
    let api, args = "";
    if (service === "etherscan") {
        api = new Etherscan(hre.config.etherscan.apiKey, "", "", chainId);
        const { abi } = require(path.join(AUTONET, `${c.name}.json`));
        args = new hre.ethers.Interface(abi).encodeDeploy(c.args).slice(2);
    } else {
        const chain = [...hre.config.blockscout.customChains, ...BLOCKSCOUT_BUILTIN].find((x) => x.chainId === chainId);
        api = new Blockscout(chain.urls.apiURL, chain.urls.browserURL);
    }
    if (await api.isVerified(c.address)) return;
    const { message: guid } = await api.verify(c.address, JSON.stringify(b.input), fqn, `v${b.solcLongVersion}`, args);
    await sleep(2000);
    const status = await api.getVerificationStatus(guid);
    if (!status.isSuccess() && !status.isAlreadyVerified()) throw new Error(status.message);
}

/// Verifies `contracts` ({name, address, args, source}) on the current network's explorers. Returns
/// [{name, address, service, ok, error}]. `wait` is the pause between attempts, in ms.
async function verifyAll(hre, contracts, { log = console.log, attempts = 6, wait = 20000 } = {}) {
    const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
    if (chainId === 31337) return [];
    const services = [];
    if (ETHERSCAN.has(chainId) && hre.config.etherscan.apiKey) services.push(["etherscan", "verify:etherscan", true]);
    if (BLOCKSCOUT.has(chainId)) services.push(["blockscout", "verify:blockscout", false]);
    services.push(["sourcify", "verify:sourcify", false]);
    // VERIFY_SERVICES=etherscan,blockscout (comma-separated) verifies on those explorers only. Without it,
    // on the first explorer above alone: the hosted Blockscout answers 429 to a run of requests and the
    // plugin's Sourcify API is gone, and each failure is retried for two minutes per contract
    const only = process.env.VERIFY_SERVICES ? process.env.VERIFY_SERVICES.split(",").map((x) => x.trim())
        : [services[0][0]];
    services.splice(0, services.length, ...services.filter((s) => only.includes(s[0])));
    log(`\nVerifying ${contracts.length} contracts on ${services.map((s) => s[0]).join(", ")} (chain ${chainId})`);

    const results = [];
    for (const c of contracts) {
        const contract = c.source ? undefined : await fullyQualified(hre, c.name);
        for (const [service, task, needsArgs] of services) {
            // Blockscout and Sourcify read the constructor arguments from the creation transaction
            const params = { address: c.address, contract, ...(needsArgs ? { constructorArgsParams: c.args } : {}) };
            const attempt = c.source === "autonet" ? () => verifyAutonet(hre, chainId, service, c) : () => hre.run(task, params);
            let error;
            for (let i = 1; i <= attempts; i++) {
                try {
                    await attempt();
                    error = undefined;
                    break;
                } catch (e) {
                    error = (e && e.message ? e.message : String(e)).split("\n")[0];
                    if (/already verified/i.test(error)) { error = undefined; break; }
                    if (i === attempts || !TRANSIENT.test(error)) break;
                    await sleep(wait);
                }
            }
            results.push({ name: c.name, address: c.address, service, ok: !error, error });
            log(`  ${error ? "FAILED  " : "verified"} ${service.padEnd(10)} ${c.name} ${c.address}${error ? `: ${error}` : ""}`);
        }
    }
    const failed = results.filter((r) => !r.ok);
    log(failed.length
        ? `Verification: ${failed.length} of ${results.length} failed; rerun scripts/verify-suite.js to retry`
        : `Verification: all ${results.length} done`);
    return results;
}

module.exports = { verifyAll, record, ETHERSCAN, BLOCKSCOUT };
