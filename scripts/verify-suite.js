// Verify the jurisdiction suite on the chain's explorers (Etherscan, Blockscout, Sourcify), from the
// deployments file deploy-jurisdiction-suite.js wrote. Already verified contracts are skipped, so it is
// safe to rerun after a failure. A DAO's contracts need nothing: they are clones of these.
//   npx hardhat run scripts/verify-suite.js --network sepolia
// DEPLOYMENT (optional): another deployments file, e.g. deployments/sepolia-jurisdiction.json
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const { verifyAll } = require("./lib/verify");
const { chainInfo } = require("./lib/network-file");

async function main() {
  const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
  const file = process.env.DEPLOYMENT
    || path.join(__dirname, "..", "deployments", `${chainInfo(chainId).name.toLowerCase()}-jurisdiction.json`);
  const dep = JSON.parse(fs.readFileSync(file, "utf8"));
  if (dep.chainId !== chainId) throw new Error(`${file} is for chain ${dep.chainId}, not ${chainId}`);
  if (!dep.contracts) throw new Error(`${file} lists no contracts: it predates verification; redeploy or list them`);
  const results = await verifyAll(hre, dep.contracts);
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exit(1); });
