// A project's steps, the same for a native and an ERC20 project: pass `token` (a TestToken) for the
// latter. Deposits are sent as value on a native project and approved on an ERC20 one.
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { passCoolingOff } = require("./coolingOff");
const { deployClone } = require("./clones");

const DAY = 86400;
const DURATION = 30 * DAY;
const Stage = { Open: 0n, Pending: 1n, Ongoing: 2n, Review: 3n, Dispute: 4n, Appealable: 5n, Closed: 6n };

/// An Economy on its own, the way the unit tests use one: signers stand in for the DAO's timelock,
/// treasury (`registry`, or the address passed as `o.registry`) and governor. Cooling-off 0 unless
/// asked, so a test signs without waiting.
async function economyFixture(o = {}) {
    const [deployer, timelock, registry, governor] = await ethers.getSigners();
    const nativeImpl = await (await ethers.getContractFactory("NativeProject")).deploy();
    const erc20Impl = await (await ethers.getContractFactory("ERC20Project")).deploy();
    const economy = await deployClone("Economy", o.arbitrationFeeBps ?? 500);
    const token = await (await ethers.getContractFactory("TestToken")).deploy();
    const rep = await (await ethers.getContractFactory("MockRepToken")).deploy();
    await economy.setImplementations(await nativeImpl.getAddress(), await erc20Impl.getAddress());
    await economy.setMinCoolingOffPeriod(o.coolingOff ?? 0);
    await economy.setCoolingOffPeriod(o.coolingOff ?? 0);
    await economy.setDisputeWindow(o.disputeWindow ?? 7 * DAY);
    await economy.setContestWindow(o.contestWindow ?? 3 * DAY);
    if (o.platformFeeBps !== undefined) await economy.setPlatformFee(o.platformFeeBps);
    if (o.authorFeeBps !== undefined) await economy.setAuthorFee(o.authorFeeBps);
    await economy.setDaoAddresses(timelock.address, o.registry ?? registry.address, governor.address, await rep.getAddress());
    return { economy, token, rep, deployer, timelock, registry, governor, nativeImpl, erc20Impl };
}

const projectAt = (rc, name) => ethers.getContractAt(name,
    rc.logs.find((l) => l.eventName === "NewProject").args.contractAddress);

/// `o`: author (signer), contractor and arbiter (signers, or omitted for an Open project), token (for
/// an ERC20 project), duration, value (the author's own funding, native only)
async function createProject(economy, o = {}) {
    const [contractor, arbiter] = [o.contractor?.address ?? ethers.ZeroAddress, o.arbiter?.address ?? ethers.ZeroAddress];
    const duration = o.duration ?? DURATION;
    const e = economy.connect(o.author);
    if (o.token) {
        const rc = await (await e.createERC20Project(o.name ?? "Project", contractor, arbiter, "terms", "repo", "desc",
            await o.token.getAddress(), duration)).wait();
        return projectAt(rc, "ERC20Project");
    }
    const rc = await (await e.createProject(o.name ?? "Project", contractor, arbiter, "terms", "repo", "desc",
        duration, { value: o.value ?? 0n })).wait();
    return projectAt(rc, "NativeProject");
}

const tokenOf = async (project) => project.token ? ethers.getContractAt("TestToken", await project.token()) : null;

/// Sends `amount` to `project` from `who` the way its currency needs: as value, or approved first
async function withMoney(project, who, amount, call) {
    const token = await tokenOf(project);
    if (!token) return call({ value: amount });
    if (amount > 0n) await (await token.connect(who).approve(await project.getAddress(), amount)).wait();
    return call({});
}

async function fund(project, backer, amount, immediateBps = 0) {
    const p = project.connect(backer);
    return project.token
        ? withMoney(project, backer, amount, () => p.sendFundsWithImmediate(amount, immediateBps))
        : p.sendFundsWithImmediate(immediateBps, { value: amount });
}

async function sign(project, contractor) {
    await passCoolingOff(project);
    return project.connect(contractor).signContract();
}

/// What `backer` must put down to dispute their share
async function depositFor(project, backer) {
    const { locked } = await project.contributions(backer.address);
    return locked * (await project.terms()).arbitrationFeeBps / 10000n;
}

async function dispute(project, backer) {
    const deposit = await depositFor(project, backer);
    return withMoney(project, backer, deposit, (v) => project.connect(backer).dispute(v));
}

/// The next transaction lands after `ts`. The test network also mines a block every two seconds of
/// real time, so the clock may already be past `ts`: then there is nothing to do.
async function after(ts) {
    if (BigInt(await time.latest()) <= BigInt(ts)) await time.setNextBlockTimestamp(BigInt(ts) + 1n);
}

/// Past the dispute window (and past any DAO hold on it)
async function passReview(project) {
    const [ends, held] = [await project.reviewEnds(), await project.heldUntil()];
    await time.increaseTo((held > ends ? held : ends) + 1n);
}

async function contest(project, contractor) {
    const fee = await project.arbitrationFee();
    return withMoney(project, contractor, fee, (v) => project.connect(contractor).contest(v));
}

/// The whole undisputed path: the contractor declares, nobody disputes, the window closes
async function release(project, contractor) {
    await project.connect(contractor).declareDone();
    await passReview(project);
    return project.closeReview();
}

/// The whole path into arbitration: the contractor declares, `backers` dispute, the window closes,
/// the contractor contests
async function toDispute(project, contractor, backers) {
    await project.connect(contractor).declareDone();
    for (const b of backers) await dispute(project, b);
    await passReview(project);
    return contest(project, contractor);
}

/// The balance of `who` in the project's currency
async function balanceOf(project, who) {
    const token = await tokenOf(project);
    const address = who.address ?? who;
    return token ? token.balanceOf(address) : ethers.provider.getBalance(address);
}

/// What `call` (a function returning a transaction) changed in who's balance of the project's
/// currency. `who` is taken to have sent it, and the gas is left out; pass `sent` false when someone
/// else did.
async function gained(project, who, call, sent = true) {
    const before = await balanceOf(project, who);
    const rc = await (await call()).wait();
    const gas = project.token || !sent ? 0n : rc.gasUsed * rc.gasPrice;
    return (await balanceOf(project, who)) - before + gas;
}

module.exports = { DAY, DURATION, Stage, economyFixture, createProject, fund, sign, depositFor, dispute, after, passReview,
    contest, release, toDispute, balanceOf, gained, tokenOf };
