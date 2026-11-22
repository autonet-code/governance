// Fee settings for the deploy scripts. Without them, a transaction's tip is whatever the RPC or the
// library suggests, which on Sepolia was sometimes 1 gwei: on mainnet that is several times the base fee.
//
//   PRIORITY_FEE_GWEI  the tip every transaction pays. Default 0.03 on Ethereum mainnet, and 0 on Arbitrum
//                      One and Etherlink (their sequencers order transactions as they arrive and their
//                      RPCs suggest 0). "rpc" asks the RPC for its suggestion at each transaction, the
//                      default on Polygon: its nodes refuse a tip under their minimum, and the RPC
//                      suggests one that passes. Elsewhere unset, which leaves the library's choice.
//   MAX_FEE_GWEI       the most any transaction pays per gas, tip included. A transaction sent while the
//                      base fee is above it waits in the mempool until the base fee comes down.
const GWEI = 10n ** 9n;
const DEFAULT_TIP = { 1: "0.03", 137: "rpc", 42161: "0", 42793: "0" };

function gwei(v) {
    const [w, f = ""] = String(v).trim().split(".");
    return BigInt(w || "0") * GWEI + BigInt((f + "000000000").slice(0, 9));
}

/// Makes every transaction sent by a signer of `signer`'s kind (the script's getContractAt and
/// getContractFactory signers too) carry the fee settings above; returns the settings in force (null when
/// none apply, and nothing is changed)
async function applyFees(ethers, signer, log = console.log) {
    const { chainId } = await ethers.provider.getNetwork();
    const tipSetting = process.env.PRIORITY_FEE_GWEI ?? DEFAULT_TIP[Number(chainId)];
    const capSetting = process.env.MAX_FEE_GWEI;
    if (tipSetting === undefined && capSetting === undefined) return null;
    const cap = capSetting === undefined ? undefined : gwei(capSetting);
    const proto = Object.getPrototypeOf(signer);
    if (proto.__feesApplied) return proto.__feesApplied;
    const send = proto.sendTransaction;
    proto.sendTransaction = async function (tx) {
        const block = await ethers.provider.getBlock("latest");
        const tip = tipSetting === undefined || tipSetting === "rpc"
            ? (await ethers.provider.getFeeData()).maxPriorityFeePerGas : gwei(tipSetting);
        // Room for the base fee to double before the transaction lands, as ethers allows by default
        let maxFeePerGas = block.baseFeePerGas * 2n + tip;
        if (cap !== undefined && maxFeePerGas > cap) maxFeePerGas = cap;
        const maxPriorityFeePerGas = tip > maxFeePerGas ? maxFeePerGas : tip;
        return send.call(this, { ...tx, type: 2, maxFeePerGas, maxPriorityFeePerGas, gasPrice: undefined });
    };
    log(`Fees: tip ${tipSetting === undefined || tipSetting === "rpc" ? "from the RPC" : `${tipSetting} gwei`}${capSetting === undefined ? "" : `, at most ${capSetting} gwei per gas`}`);
    proto.__feesApplied = { tip: tipSetting, cap: capSetting };
    return proto.__feesApplied;
}

module.exports = { applyFees, gwei };
