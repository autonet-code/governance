// Copies the compiled autonet core contracts (ABI + bytecode) into test/fixtures/autonet so the
// jurisdiction tests run against the real Substrate, ServiceMarket and AnchorElection
// instead of local mocks, and AutonetSetup deploys them as implementations. Each one's compiler
// input (only the sources it uses) and metadata go to test/fixtures/autonet/build/, so the suite
// deploy can verify them on the explorers (scripts/lib/verify.js). Compile the autonet repo first
// (npx hardhat compile there).
//
// Usage: node scripts/sync-autonet-artifacts.js [path to autonet repo, default ../../autonet]
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const autonet = path.resolve(process.argv[2] || path.join(__dirname, "..", "..", "..", "autonet"));
const out = path.join(__dirname, "..", "test", "fixtures", "autonet");
const contracts = [
  ["Substrate.sol", "Substrate"],
  ["ServiceMarket.sol", "ServiceRegistry"],
  ["ServiceMarket.sol", "PaymentChannel"],
  ["AnchorElection.sol", "AnchorElection"],
];

fs.mkdirSync(path.join(out, "build"), { recursive: true });
for (const [file, name] of contracts) {
  const dir = path.join(autonet, "artifacts", "contracts", "core", file);
  const a = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8"));
  fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify({ contractName: name, abi: a.abi, bytecode: a.bytecode }));
  const dbg = JSON.parse(fs.readFileSync(path.join(dir, `${name}.dbg.json`), "utf8"));
  const build = JSON.parse(fs.readFileSync(path.join(dir, dbg.buildInfo), "utf8"));
  const metadata = build.output.contracts[a.sourceName][name].metadata;
  const used = Object.keys(JSON.parse(metadata).sources);
  const input = { ...build.input, sources: Object.fromEntries(used.map((k) => [k, build.input.sources[k]])) };
  fs.writeFileSync(path.join(out, "build", `${name}.json`), JSON.stringify({
    sourceName: a.sourceName, contractName: name, solcLongVersion: build.solcLongVersion, input, metadata }));
  console.log(`  ${name} (solc ${build.solcLongVersion}, ${used.length} sources)`);
}
const commit = execSync("git rev-parse HEAD", { cwd: autonet }).toString().trim();
const dirty = execSync("git status --porcelain contracts", { cwd: autonet }).toString().trim() !== "";
fs.writeFileSync(path.join(out, "SOURCE.json"), JSON.stringify({ repo: "autonet-code/node", commit, contractsDirty: dirty, syncedAt: new Date().toISOString() }, null, 2) + "\n");
console.log(`Synced from ${autonet} @ ${commit}${dirty ? " (uncommitted contract changes)" : ""}`);
