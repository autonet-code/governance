// Helpers for tests that run against the real autonet contracts (test/fixtures/autonet).
const { ethers } = require("hardhat");

function autonet(name, signer) {
    const a = require(`../fixtures/autonet/${name}.json`);
    return new ethers.ContractFactory(a.abi, a.bytecode, signer);
}

// An earner's claim leaf in an anchor's root: the amounts it takes of each token's pool, tokens in
// ascending order, and its seed (6-decimal value units: its part of the REP floor's top-up, capped per
// epoch at the floor the Substrate stored at the previous anchor). As a single-leaf tree it is the
// root, and the proof is empty.
const CLAIM_TAG = ethers.id("autonet.claim");
function claimLeaf(earner, tokens, amounts, seed = 0n) {
    const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes32", "address", "address[]", "uint256[]", "uint256"], [CLAIM_TAG, earner, tokens, amounts, seed]));
    return ethers.keccak256(inner);
}

// `payer` pays `gross` of an index token for a service to `recipient`: the Substrate keeps the fee,
// which funds the treasury share and the tool pool (the payer is funded and approves first)
async function payForService(substrate, token, payer, recipient, gross, requestId) {
    await token.mint(payer.address, gross);
    await token.connect(payer).approve(await substrate.getAddress(), gross);
    return substrate.connect(payer).payForService(await token.getAddress(), recipient, gross, requestId);
}

// The arguments of the next anchor in the chain, cut off at the latest block: a cutoff must be after
// the previous one and before the anchoring block
async function anchorArgs(substrate, epochId, claimRoot = ethers.ZeroHash) {
    let ts = (await ethers.provider.getBlock("latest")).timestamp;
    if (BigInt(ts) <= await substrate.latestCutoff()) {
        await ethers.provider.send("evm_mine", []);
        ts = (await ethers.provider.getBlock("latest")).timestamp;
    }
    return [epochId, ethers.id(`root:${epochId}`), await substrate.latestEpochRoot(), await substrate.latestAnchorHash(),
        `cid:${epochId}`, ethers.ZeroHash, claimRoot, ts];
}

// Anchors the next epoch as `governor`, the only address the Substrate accepts anchors from (the DAO
// timelock in production, so an anchor is a DAO proposal)
async function submitAnchor(substrate, governor, epochId, agentMintRoot = ethers.ZeroHash) {
    return substrate.connect(governor).anchor(...(await anchorArgs(substrate, epochId, agentMintRoot)));
}

// Registers `agent` on the Substrate without a parent, bound to `owner` (self-owned by default):
// the owner signs the EIP-712 OwnerBinding{agent, parent, nonce}
async function registerAgent(substrate, agent, peerId = "0x01", owner = agent) {
    const domain = {
        name: "AutonetSubstrate", version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await substrate.getAddress(),
    };
    const types = { OwnerBinding: [
        { name: "agent", type: "address" }, { name: "parent", type: "address" }, { name: "nonce", type: "uint256" }] };
    const binding = { agent: agent.address, parent: ethers.ZeroAddress, nonce: await substrate.bindingNonce(agent.address) };
    const sig = await owner.signTypedData(domain, types, binding);
    return substrate.connect(agent).registerAgentBound(peerId, owner.address, ethers.ZeroAddress, sig);
}

module.exports = { autonet, claimLeaf, payForService, anchorArgs, submitAnchor, registerAgent };
