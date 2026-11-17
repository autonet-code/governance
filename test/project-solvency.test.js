// A project never owes more than it holds. Every path to Closed is run with random backers, odd
// amounts, immediate portions and fee settings (from fixed seeds, so a failure repeats): each backer
// must receive exactly what the rules give them, every withdrawal must succeed in any order, and at
// most rounding dust may stay behind. Where the clock alone decides a step, the test leaves it to
// chance whether anyone takes that step before the next call, since the outcome must not depend on it.
// SOLVENCY_RUNS sets how many random projects each path gets (default 5).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const P = require("./helpers/projects");
const { deployClone } = require("./helpers/clones");
const { Stage, DAY } = P;

function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const PATHS = ["vetoOpen", "vetoPending", "vetoOngoing", "reimburse", "expire", "vetoInWindow", "vetoHeld", "undisputed",
    "uncontested", "vetoAfterWindow", "vetoAfterContractorWithdrew", "vetoDispute", "timeout", "ruling", "vetoAppealable",
    "overruleRuling", "overruleSilent", "vetoExpired", "vetoTimedOut", "vetoFinal"];

async function fixture(o) {
    const [deployer, timelock, registry] = await ethers.getSigners();
    const nativeImpl = await (await ethers.getContractFactory("NativeProject")).deploy();
    const erc20Impl = await (await ethers.getContractFactory("ERC20Project")).deploy();
    const governor = await (await ethers.getContractFactory("MockProposalGovernor")).deploy();
    const economy = await deployClone("Economy", o.arb);
    const token = await (await ethers.getContractFactory("TestToken")).deploy();
    const rep = await (await ethers.getContractFactory("MockRepToken")).deploy();
    await economy.setImplementations(await nativeImpl.getAddress(), await erc20Impl.getAddress());
    await economy.setMinCoolingOffPeriod(0);
    await economy.setCoolingOffPeriod(0);
    await economy.setPlatformFee(o.platform);
    await economy.setAuthorFee(o.author);
    await economy.setMaxImmediateBps(5000);
    await economy.setDaoAddresses(timelock.address, registry.address, await governor.getAddress(), await rep.getAddress());
    return { economy, token, governor, deployer, timelock, registry };
}

async function past(ts) {
    if (BigInt(await time.latest()) <= BigInt(ts)) await time.increaseTo(BigInt(ts) + 1n);
}

async function hold(f, p, days) {
    const targets = [await p.getAddress()], values = [0], calldatas = [p.interface.encodeFunctionData("daoVeto")];
    const desc = ethers.hexlify(ethers.randomBytes(32));
    const id = await f.governor.hashProposal(targets, values, calldatas, desc);
    await f.governor.setProposal(id, 1, BigInt(await time.latest()) + BigInt(days * DAY), 0);
    await p.registerDaoProposal(targets, values, calldatas, desc);
}

for (const kind of ["native", "ERC20"]) {
    describe(`Project solvency, randomized (${kind})`, function () {
        this.timeout(0);
        const RUNS = Number(process.env.SOLVENCY_RUNS || 5);

        for (const path of PATHS) {
            it(`${path}: every backer gets exactly their part, everything can be withdrawn, at most dust stays`, async function () {
                for (let run = 0; run < RUNS; run++) {
                    const seed = PATHS.indexOf(path) * 1000 + run + (kind === "ERC20" ? 500 : 0);
                    const r = rng(seed);
                    const pick = (xs) => xs[Math.floor(r() * xs.length)];
                    const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
                    const cfg = {
                        platform: pick([100, 5000, 100, int(100, 5000)]),
                        author: pick([0, 2500, 100, int(0, 2500)]),
                        arb: pick([0, 2500, 500, 1, int(0, 2500)]),
                    };
                    const f = await fixture(cfg);
                    const signers = await ethers.getSigners();
                    const [author, contractor, arbiter] = signers.slice(4, 7);
                    const n = int(1, 6);
                    const backers = signers.slice(7, 7 + n);
                    const token = kind === "ERC20" ? f.token : null;
                    if (token) for (const s of [contractor, ...backers]) await token.transfer(s.address, ethers.parseEther("5000"));

                    const open = path === "vetoOpen";
                    const p = await P.createProject(f.economy, open ? { author, token } : { author, contractor, arbiter, token });
                    const addr = await p.getAddress();
                    const held = () => P.balanceOf(p, addr);
                    const checkEscrow = async () => { if (token) expect(await p.escrowed()).to.equal(await held()); };

                    // Fund with odd amounts and odd immediate portions
                    const amount = () => pick([1n, 3n, 7n, 999n, 10001n, BigInt(int(1, 1e9)),
                        ethers.parseEther("1") + BigInt(int(0, 1e6)), BigInt(int(1, 1e9)) * 1000000007n + 1n]);
                    const C = new Map(); // backer => { total, immediate, locked }
                    const fundOne = async (b) => {
                        const a = amount(), bps = BigInt(pick([0, 0, 5000, 1, 3333, int(0, 5000)]));
                        await P.fund(p, b, a, bps);
                        const c = C.get(b.address) ?? { total: 0n, immediate: 0n, locked: 0n };
                        const imm = a * bps / 10000n;
                        C.set(b.address, { total: c.total + a, immediate: c.immediate + imm, locked: c.locked + a - imm });
                    };
                    for (const b of backers) { await fundOne(b); if (r() < 0.3) await fundOne(b); }
                    // Some leave before signing, and some of those come back
                    for (const b of backers.slice(1)) {
                        if (r() < 0.2) {
                            const got = await P.gained(p, b, () => p.connect(b).withdrawAsContributor());
                            expect(got).to.equal(C.get(b.address).total);
                            C.delete(b.address);
                            if (r() < 0.5) await fundOne(b);
                        }
                    }
                    await checkEscrow();
                    const live = backers.filter((b) => C.has(b.address));
                    const v = BigInt(cfg.platform);
                    const keep = (x) => x * (10000n - v) / 10000n;
                    const expected = new Map();
                    const veto = () => p.connect(f.timelock).daoVeto();
                    const disputers = new Set();
                    const dep = (b) => C.get(b.address).locked * BigInt(cfg.arb) / 10000n;

                    await (async () => {
                        if (path === "vetoOpen" || path === "vetoPending") {
                            await veto();
                            for (const b of live) expected.set(b.address, keep(C.get(b.address).total));
                            return;
                        }
                        await P.sign(p, contractor);
                        await checkEscrow();
                        if (path === "vetoOngoing" || path === "reimburse" || path === "expire" || path === "vetoExpired") {
                            if (path === "vetoOngoing") await veto();
                            if (path === "reimburse") await p.connect(contractor).reimburse();
                            if (path === "expire") { await past(await p.deadline()); if (r() < 0.5) await p.closeExpired(); }
                            // The duration ended: the project closed by the clock, and a veto finds nothing to do
                            if (path === "vetoExpired") { await past(await p.deadline()); await veto(); }
                            for (const b of live) {
                                const l = C.get(b.address).locked;
                                expected.set(b.address, path === "vetoOngoing" ? keep(l) : l);
                            }
                            return;
                        }
                        await p.connect(contractor).declareDone();
                        if (path !== "undisputed") {
                            for (const b of live) if (r() < 0.5) disputers.add(b.address);
                            if (disputers.size === 0) disputers.add(live[0].address);
                            for (const b of live) if (disputers.has(b.address)) await P.dispute(p, b);
                        }
                        await checkEscrow();
                        const D = (b) => disputers.has(b.address);
                        const refundAll = (fee) => {
                            for (const b of live) {
                                const l = C.get(b.address).locked;
                                expected.set(b.address, (fee ? keep(l) : l) + (D(b) ? dep(b) : 0n));
                            }
                        };
                        const refundDisputed = (fee, percent, charged) => {
                            for (const b of live) {
                                if (!D(b)) { expected.set(b.address, 0n); continue; }
                                const l = C.get(b.address).locked * (100n - percent) / 100n;
                                expected.set(b.address, (fee ? keep(l) : l) + (charged ? dep(b) * (100n - percent) / 100n : dep(b)));
                            }
                        };
                        if (path === "vetoInWindow") { await veto(); return refundAll(true); }
                        if (path === "vetoHeld") {
                            await hold(f, p, 10);
                            await past(await p.reviewEnds());
                            expect(await p.heldByDao()).to.equal(true);
                            await veto();
                            return refundAll(true);
                        }
                        if (r() < 0.3) await hold(f, p, pick([3, 10]));
                        await P.passReview(p);
                        if (path === "undisputed") {
                            if (r() < 0.5) await p.closeReview();
                            return refundDisputed(false, 0n, false);
                        }
                        if (path === "uncontested") {
                            if (r() < 0.5) await p.connect(contractor).withdrawAsContractor().catch(() => {});
                            await past(await p.contestDeadline());
                            if (r() < 0.5) await p.closeReview();
                            return refundDisputed(false, 0n, false);
                        }
                        if (path === "vetoAfterWindow") { await veto(); return refundDisputed(true, 0n, false); }
                        if (path === "vetoAfterContractorWithdrew") {
                            await p.connect(contractor).withdrawAsContractor().catch(() => {});
                            await veto();
                            return refundDisputed(true, 0n, false);
                        }
                        await P.contest(p, contractor);
                        await checkEscrow();
                        if (path === "vetoDispute") { await veto(); return refundDisputed(true, 0n, false); }
                        if (path === "timeout" || path === "vetoTimedOut") {
                            await past(await p.arbitrationDeadline());
                            if (path === "vetoTimedOut") await veto(); // the arbiter's time ended: nothing to veto
                            else if (r() < 0.5) await p.arbitrationPeriodExpired();
                            return refundDisputed(false, 0n, false);
                        }
                        const percent = BigInt(pick([0, 100, 1, 99, 33, 50, int(0, 100)]));
                        if (path === "overruleSilent") {
                            await time.increase(Number((await p.terms()).appealPeriod) + 1);
                            await p.connect(f.timelock).daoOverrule(percent, "dao");
                            return refundDisputed(false, percent, true);
                        }
                        await p.connect(arbiter).arbitrate(percent, "ruling");
                        if (path === "vetoAppealable") { await veto(); return refundDisputed(true, 0n, false); }
                        if (path === "overruleRuling") {
                            const p2 = BigInt(pick([0, 100, 33, int(0, 100)]));
                            await p.connect(f.timelock).daoOverrule(p2, "dao");
                            return refundDisputed(false, p2, true);
                        }
                        await past(await p.appealEnds());
                        if (path === "vetoFinal") await veto(); // the ruling is past appeal: nothing to veto
                        else if (r() < 0.5) await p.finalizeArbitration();
                        return refundDisputed(false, percent, true);
                    })();
                    await checkEscrow();

                    // Everyone takes what is theirs, in any order
                    const actions = live.map((b) => ({ b }));
                    actions.push({ contractor: true });
                    for (let i = actions.length - 1; i > 0; i--) {
                        const j = Math.floor(r() * (i + 1));
                        [actions[i], actions[j]] = [actions[j], actions[i]];
                    }
                    const tag = `seed ${seed} cfg ${JSON.stringify(cfg)}`;
                    for (const a of actions) {
                        if (a.contractor) {
                            if (!open && (await p.availableToContractor()) > 0n) await p.connect(contractor).withdrawAsContractor();
                            else if (!open) await p.connect(contractor).withdrawAsContractor().catch(() => {});
                        } else {
                            const got = await P.gained(p, a.b, () => p.connect(a.b).withdrawAsContributor());
                            expect(got, `${tag} backer`).to.equal(expected.get(a.b.address));
                            await expect(p.connect(a.b).withdrawAsContributor()).to.be.reverted;
                        }
                    }
                    expect(await p.stage(), tag).to.equal(Stage.Closed);
                    expect(await p.availableToContractor(), tag).to.equal(0n);
                    await checkEscrow();
                    // Rounding dust only: one wei per division per backer at most
                    expect(await held(), `${tag} left behind`).to.be.lte(BigInt(3 * live.length + 3));
                }
            });
        }
    });
}
