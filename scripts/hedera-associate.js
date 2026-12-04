// Hedera build: associates a jurisdiction's index-token receivers with an HTS token (HIP-719), so
// Hedera delivers the token to them: the Registry (treasury), ToolBond, Substrate and PaymentChannel.
// Anyone may call associateToken; each one already associated is skipped by the token (code 194).
//   JURISDICTION=deployments/autonet-jurisdiction-hedera.json TOKEN=0x...068cda \
//     npx hardhat run scripts/hedera-associate.js --network hedera
const { ethers } = require("hardhat");
const fs = require("fs");

const ABI = ["function associateToken(address token)", "event TokenAssociated(address indexed token, uint256 responseCode)"];

async function main() {
  const j = JSON.parse(fs.readFileSync(process.env.JURISDICTION, "utf8"));
  const token = process.env.TOKEN;
  if (!token) throw new Error("TOKEN: the HTS token's EVM address");
  const targets = { registry: j.dao.registry, toolBond: j.autonet.toolBond,
                    substrate: j.autonet.substrate, paymentChannel: j.autonet.paymentChannel };
  const [signer] = await ethers.getSigners();
  for (const [name, at] of Object.entries(targets)) {
    const c = new ethers.Contract(at, ABI, signer);
    // One at a time: Hedera has no mempool
    const rc = await (await c.associateToken(token, { gasLimit: 2_500_000 })).wait();
    const ev = rc.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).find(Boolean);
    console.log(`  ${name.padEnd(15)} ${at}  ${ev ? `associated (code ${ev.args.responseCode})` : "no TokenAssociated event"}  tx ${rc.hash}`);
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
