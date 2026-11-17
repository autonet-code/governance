# Trustless Economy

The Economy is a jurisdiction's marketplace for work. An author posts a project, backers fund it into escrow, and a contractor signs and delivers. When the contractor declares the work done, each backer decides for their own share: a share nobody disputes is paid, and a disputed one goes to an arbiter if the contractor stands by the work. The jurisdiction (its Governor and Timelock) sits above every project: it can veto, hear appeals, and tune the economy's parameters. Paid work and funded work both accrue reputation (REP) in the jurisdiction. The Economy is the `economy` [module](modules.md): `EconomySetup` deploys and configures it for a DAO's core, and attaching it records `jurisdiction.economy` and `jurisdiction.economy.rep_claim` in the Registry.

Contracts:

| Contract | Role |
|----------|------|
| `contracts/Economy.sol` | One per jurisdiction. Deploys projects as minimal clones, holds DAO-governed parameters, keeps the earnings/spending ledger that REP is minted from. |
| `contracts/ProjectBase.sol` | The escrow and its rules, shared by both project types. |
| `contracts/NativeProject.sol` | A project paid in the chain's native currency: `ProjectBase` plus how native currency moves. |
| `contracts/ERC20Project.sol` | A project paid in one ERC20 token: `ProjectBase` plus SafeERC20 transfers and the `escrowed` count. |
| `contracts/EconomyRepClaim.sol` | One per Economy. A RepToken minter that mints REP for a member's earnings and spendings, at the jurisdiction's parities. |
| `contracts/modules/EconomySetup.sol` | The module setup: clones, configures and hands over an Economy and its EconomyRepClaim. |
| `contracts/IEconomy.sol` | Callbacks projects make into the Economy (`updateEarnings`, `registerBacker`, `registerProjectRoles`). |
| `contracts/IGovernedEconomy.sol` | Parameter getters projects read from the Economy. |

See also: [architecture.md](architecture.md) for how the suite is wired, [governance.md](governance.md) for the proposal lifecycle, [registry-settings.md](registry-settings.md) for every parameter and registry key, [immediate-release.md](immediate-release.md) for advance payments, [technical-reference.md](technical-reference.md) for full signatures, [deployments.md](deployments.md) for addresses, and [autonet.md](autonet.md) for the AI layer built on top.

## Roles

| Role | Who | Can do | Paid |
|------|-----|--------|------|
| Author | Creator of the project (needs `projectThreshold` REP) | Set the parties and the project's duration if not set at creation, fund | Author fee on every contractor payout |
| Backer | Anyone who funds | Fund, withdraw before signing, dispute their own locked share during the dispute window, withdraw what comes back after close | Refund per outcome; REP for what they spent |
| Contractor | Named by author | Sign, declare the work done, contest disputes, reimburse (cancel), withdraw | Payouts net of platform and author fees |
| Arbiter | Named by author | Rule 0 to 100% while in Dispute | The arbiter fee net of platform fee, only if they ruled |
| DAO (Timelock) | The jurisdiction | Veto any non-closed project, overrule a ruling inside the appeal window (or a silent arbiter), set parameters | Platform fees and the fee of a dispute it ruled in a silent arbiter's place go to the Registry (treasury) |
| DAO member | Anyone who can propose in the Governor | Appeal by proposing a `daoOverrule` | |

The contractor is more than an address: backers accept this contractor and this arbiter by staying through the cooling-off, and a contractor who signs and delivers nothing, declares falsely or leaves disputes unanswered loses that standing. The project records each of those outcomes as an event (`DurationExpired`, `DisputeUncontested`, `ArbitrationDecision`, `DaoOverruled`), and the DAO can act on them.

## Stages

```
Open --setParties--> Pending --signContract--> Ongoing
Ongoing --declareDone (contractor, before the deadline)--> Review
Ongoing --reimburse (contractor)-----------------------> Closed (backers take everything back)
Ongoing --closeExpired (anyone, after the deadline)----> Closed (backers take everything back)

Review: backers dispute their own shares until reviewEnds
Review --dispute window closes, nothing disputed--------------------> Closed (every locked share to the contractor)
Review --dispute window closes, some shares disputed----------------> undisputed shares to the contractor, then:
            contest (contractor, until contestDeadline) -----------> Dispute
            no contest by contestDeadline -------------------------> Closed (disputed shares and deposits back to their backers)

Dispute --arbitrate--> Appealable --finalizeArbitration (after appeal window)--> Closed
Dispute (arbiter silent past appealPeriod) --daoOverrule (Timelock)--> Closed
Appealable (inside the appeal window) --daoOverrule (Timelock)--> Closed
Dispute --arbitrationPeriodExpired (arbitrationTimeout)--> Closed (disputed shares and both sides' deposits back, no fee)
any stage except Closed --daoVeto (Timelock)--> Closed (refund of what is still held for backers, less the platform fee)
```

Stage numbers: Open 0, Pending 1, Ongoing 2, Review 3, Dispute 4, Appealable 5, Closed 6.

If the contractor and arbiter are both passed to `createProject`, the project starts in Pending (cooling-off starts at creation). Otherwise it starts in Open.

### Who can call what

| Function | Caller | Stage | Effect |
|----------|--------|-------|--------|
| `setParties(contractor, arbiter, termsHash, duration)` | Author | Open | Sets parties, fixes the project's [terms](#terms), starts cooling-off, moves to Pending |
| `sendFunds` / `sendFundsWithImmediate(bps)` | Anyone | Open, Pending | Adds funds; `bps <= maxImmediateBps` is paid out at signing (see [immediate-release.md](immediate-release.md)). Native: `msg.value`, also plain transfers via `receive()`. ERC20: `(amount)` / `(amount, bps)`, pulled with `safeTransferFrom` |
| `withdrawAsContributor()` | Backer | Open, Pending | Full refund of everything contributed |
| `signContract()` | Contractor | Pending, after cooling-off, `projectValue > 0`, not held by a DAO proposal | Sets `deadline = now + duration`, pays out the immediate portion (no platform fee, no REP, the author's fee still), moves to Ongoing. The contractor puts nothing down |
| `declareDone()` | Contractor | Ongoing, until `deadline` | Opens the dispute window (`reviewEnds = now + disputeWindow`), moves to Review |
| `reimburse()` | Contractor | Ongoing | Closes with nothing to the contractor (backers get locked funds back) |
| `closeExpired()` | Anyone | Ongoing, strictly after `deadline` | Closes with nothing to the contractor: the duration ended with no declaration. Emits `DurationExpired` |
| `dispute()` | Backer with locked funds | Review, until `reviewEnds`, once | Marks the backer's own locked share disputed and takes their deposit, the arbiter fee for that share |
| `closeReview()` | Anyone | Review, after `reviewEnds`, not held | Gives the contractor the undisputed shares; closes if nothing was disputed, or if `contestDeadline` has passed with no contest (`DisputeUncontested`) |
| `contest()` | Contractor | Review, after `reviewEnds`, not held, until `contestDeadline` | Takes the contractor's deposit, equal to the disputing backers' deposits together; moves to Dispute |
| `arbitrate(percent, rulingHash)` | Arbiter | Dispute, until `arbitrationDeadline` | Records ruling, opens the appeal window (`appealPeriod`), moves to Appealable. After the deadline the arbiter can't rule, even while a DAO proposal holds the timeout close |
| `registerDaoProposal(targets, values, calldatas, descriptionHash)` | Anyone (the indexer does it on `ProposalCreated`) | Pending until cooling-off ends, Ongoing until `deadline`, Review until `reviewEnds`, Dispute until `arbitrationDeadline`, Appealable until `appealEnds` | Registers a live proposal that calls `daoVeto` or `daoOverrule` on this project, so it holds (see [DAO proposal holds](#dao-proposal-holds)) |
| `daoOverrule(percent, rulingHash)` | Timelock (an executed proposal) | Appealable inside the window (or after it, while the hold of an overrule registered in time lasts), or Dispute once `appealPeriod` has passed with no ruling, until `arbitrationDeadline` (or while a hold registered before it lasts) | Finalizes with the DAO's percentage |
| `finalizeArbitration()` | Anyone | Appealable, after window, not held | Finalizes with the arbiter's ruling |
| `arbitrationPeriodExpired()` | Anyone | Dispute, strictly after `arbitrationDeadline`, not held | Closes: disputed shares and both sides' deposits go back, no arbiter fee |
| `daoVeto()` | Timelock | Any but Closed | Closes; backers get back what the project still holds for them, less the platform fee (see [Vetoes](#vetoes)) |
| `withdrawAsContractor()` | Contractor | Any, once something is theirs | Pays `availableToContractor` through the fee path: the undisputed shares once the dispute window has closed, their part of the disputed ones once ruled |
| `withdrawAsContributor()` | Backer | Closed | Pays the backer's exit amount once (`contributorSettled`): what comes back of their contribution and of their deposit |
| `claimOwed()` / `payOwed(payee)` | A payee the project couldn't pay / anyone, for a payee | Any | Pays out `owed[payee]` to the payee |
| `sweepOrphanedTokens(token)` | Timelock | Any (ERC20Project only) | Sends tokens above `escrowed` (what the project still owes) to the Registry |

**The steps the clock decides.** Four steps need nobody's permission and no particular caller, because the clock alone decides them: `closeExpired()` once the duration has ended, `closeReview()` once the dispute window has closed, `arbitrationPeriodExpired()` once the arbiter's time has run out, and `finalizeArbitration()` once a ruling is past its appeal period (the last two only while no DAO proposal holds them). What happens next never depends on whether somebody took the step: `withdrawAsContractor`, `withdrawAsContributor`, `daoVeto` and `daoOverrule` first bring the project to where the clock already put it. A contractor withdrawing after the window settles it, a backer withdrawing after the duration ended closes the project, and a veto or an overrule that lands on a project that has run its course by the clock finds it closed (`test/project-clock.test.js`).

### Terms

When the parties are named (`setParties`, or creation with both), the project copies the jurisdiction's settings and keeps them: `terms()` returns `platformFeeBps`, `authorFeeBps`, `arbitrationFeeBps`, `disputeWindow`, `contestWindow`, `arbitrationTimeout`, `appealPeriod` and the `duration` the author set. Everything the project does afterwards uses these, and `TermsFixed` announces them. A vote that changes a setting applies to projects whose parties are named afterwards, never to money already committed under the old value: the cooling-off is where backers examine the contractor, the arbiter and these terms, so what they examined is what the project runs on.

One setting is read live: `maxImmediateBps`, checked when a backer funds (the portion is the backer's own choice). A project still in Open has no terms yet, but it carries the platform fee of its creation, which is all a veto can take from it: a vote can't raise the fee and veto an open project at the new rate.

`duration` is the author's to set, per project: how long after signing the contractor has to declare the work done (`deadline`). It must be above zero; the only upper limit is technical (`MAX_DURATION`, 100 years), since backers accept the duration like every other term by staying through the cooling-off.

### Cooling-off

`coolingOffPeriodEnds = now + economy.coolingOffPeriod()`, set by `setParties` or at creation when parties are named.

Cooling-off does not have to fit a proposal lifecycle: a veto proposal registered on the project before it ends holds signing until the proposal could last land (see [DAO proposal holds](#dao-proposal-holds)). It is the backers' time to withdraw, never shorter than `minCoolingOffPeriod`, which the deployer fixes before the DAO takes over (`EconomySetup` applies its own: 1 day, or 60 seconds on a local chain). `setCoolingOffPeriod` reverts below it. The value is fixed per project when cooling-off starts; later parameter changes do not affect it. Funding during Pending does not extend cooling-off, and backers can still withdraw in full until the contract is signed.

### DAO proposal holds

A project waits for its DAO (`contracts/DaoProposalHold.sol`). `registerDaoProposal(targets, values, calldatas, descriptionHash)` is permissionless. The project checks that the calls veto or overrule this project and, through the Governor's `hashProposal` and `state`, that the proposal is live. Registration is open only inside a window:

| Stage | Window | Holds |
|-------|--------|-------|
| Pending | until `coolingOffPeriodEnds` | `signContract` |
| Ongoing | until `deadline` | nothing yet: the hold carries into Review, so a veto proposed while the work is under way isn't beaten by a declaration and a short dispute window |
| Review | until `reviewEnds` | the payout of the undisputed shares (`closeReview`, `contest`, and the contractor's and backers' withdrawals); `contestDeadline` moves with it |
| Dispute | until `arbitrationDeadline` | `arbitrationPeriodExpired` |
| Appealable | until `appealEnds` | `finalizeArbitration` |

In any other stage it reverts ("Nothing to hold in this stage"), and after the window too ("The window to hold this project has closed"). A veto still lands at any time before the project closes; only a veto registered in time holds signing or the payout. A dispute window is usually shorter than a proposal's lifecycle, so without the hold a veto could never land before the undisputed shares are paid.

The project keeps one timestamp, `heldUntil`: the latest moment any registered proposal could land, taken from the proposal itself at registration. For a proposal not yet queued it is `proposalDeadline + GRACE + timelock minDelay + GRACE`; for a queued one, `eta + GRACE` (`GRACE = 1 day`). Registering again, or registering more proposals, only ever raises it to the latest. The held calls revert with "A DAO proposal about this project is pending" until `block.timestamp > heldUntil`. The hold doesn't end early when a proposal fails: once anyone files, the project waits the full time. That is the accepted cost of keeping no list, so no number of filings can block a real appeal or cost gas to check. A registered overrule (in Dispute or Appealable) lands even after the appeal window, while its hold lasts (`overruleFiled`); once the hold has ended the ruling is final by the clock. It emits `DaoProposalRegistered(proposalId, overrule, heldUntil)`; `heldByDao()` and `heldUntil()` expose the state.

The indexer registers these proposals when it sees `ProposalCreated`, paying gas from `INDEXER_RELAYER_KEY` (on localhost, hardhat's public account #9). If the indexer is down, anyone can register.

### The dispute window

- A backer decides for their own money only. Nobody's vote releases or withholds anyone else's share, so funding a project from many addresses gives the contractor nothing: those addresses can only stay silent about their own shares.
- Only locked funds can be disputed; immediate portions were paid at signing.
- To dispute, a backer deposits `locked * arbitrationFeeBps / 10000`. The deposit is what makes a dispute cost something when the work was in fact delivered.
- Silence releases. A share nobody disputed by `reviewEnds` is the contractor's, whatever happens to the disputed ones afterwards. The window is the backers' protection against a contractor who declares without delivering, so a backer has to watch for `WorkDeclared`.
- The contractor answers all the disputes at once: `contest()` matches the deposits and sends every disputed share to the arbiter. Not contesting by `contestDeadline` (`reviewEnds`, or the end of a DAO hold if later, plus `contestWindow`) concedes them all: the disputing backers get share and deposit back, and the arbiter is never involved.

### Arbitration and appeals

| Item | Value |
|------|-------|
| Arbiter fee | `arbitrationFee`: the sum of the disputing backers' deposits, so `arbitrationFeeBps` of what is disputed (rounded down per backer). The rate is set at deployment (`EconomyParams.arbitrationFeeBps`), changeable by `setArbitrationFee`, at most 25% |
| Backer's deposit | `locked * arbitrationFeeBps / 10000`, paid when disputing (Native: `msg.value >= deposit`, the rest refunded; ERC20: exactly the deposit pulled) |
| Contractor's deposit | `arbitrationFee`, paid when contesting, the same way |
| Appeal window | `appealPeriod`, default 7 days, no floor. An overrule registered inside it holds finalization until it could last land |
| Arbiter exclusive window | The DAO can only rule on a silent arbiter's dispute after `disputeStarted + appealPeriod` |
| Arbitration timeout | `arbitrationTimeout`, default 30 days (`arbitrationDeadline = disputeStarted + arbitrationTimeout`) |

On finalization (`finalizeArbitration` or `daoOverrule`) with `percent` to the contractor:

```
availableToContractor += totalDisputed * percent / 100
disputing backer gets   locked  * (100 - percent) / 100     of their share
                        deposit * (100 - percent) / 100     of their deposit
contractor gets back    contractorDeposit * percent / 100
```

The arbiter fee is divided the way the ruling divides the shares, so the side the ruling goes against pays it: at 0% the contractor's deposit pays the whole fee and the backers get theirs back, at 100% the backers' deposits pay it, and in between each side pays its part. Every division rounds down, so the project never owes more than it holds (at most a few units of dust stay behind).

The fee goes to the arbiter through the fee path (platform fee, no author fee) if the arbiter ruled. If the arbiter never ruled (the DAO ruled from Dispute), it goes to the Registry. A veto or the arbitration timeout skips arbitration accounting: nobody pays the fee and both sides get their deposits back in full.

The appeal flow lives entirely in the DAO: a member creates a Governor proposal calling `project.daoOverrule(percent, reasoning)`; once it is registered on the project before the window closes (the indexer does this, or anyone with `registerDaoProposal`), the ruling can't finalize until the proposal could last land, and if it passes and executes it replaces the ruling, even after the window. Otherwise anyone can finalize with the arbiter's ruling once the window closes. The indexer also sets `appealProposalId` on the project, so trustless.business can show the appeal as underway. See [governance.md](governance.md) for proposal timing.

### Vetoes

`daoVeto()` works at any time before the project closes: the DAO has the last word on what happens in its economy. What it refunds depends on when it lands:

| Lands | Backers get back, less the platform fee | Contractor |
|-------|------------------------------------------|------------|
| Open or Pending | everything, immediate portions included | nothing was paid |
| Ongoing, or Review before the window has closed | every locked share | keeps the immediate portions paid at signing |
| After the window has closed (contest pending, Dispute, Appealable) | the disputed shares | keeps the undisputed shares, which were theirs when the window closed |
| After the project has run its course by the clock (its duration ended, its disputes conceded, its arbiter timed out, its ruling past appeal) | what that outcome gives them, with no fee | the veto does nothing |

Deposits go back in full to both sides, and an arbiter who had ruled is not paid. A veto proposal registered during the dispute window holds the payout until it could last land, so it lands before anything is paid. `daoVeto()` on a project that has already closed does nothing, so a proposal that vetoes several projects still lands on the ones that are open.

## Money flows

### Fee path

Every payout that accrues reputation goes through `_payWithFees(payee, amount, withAuthorFee)`, and only those pay the platform fee: the fee is the price of reputation.

```
platformFee = amount * platformFeeBps / 10000, rounded up -> Registry (treasury)
authorFee   = (amount - platformFee) * authorFeeBps / 10000 -> author   (contractor payouts only)
net         = amount - platformFee - authorFee           -> payee
```

| Payout | Platform fee | Author fee | REP accrues to |
|--------|--------------|------------|----------------|
| Immediate release at signing | no | yes, on the whole amount | none |
| Escrow release (`withdrawAsContractor`) | yes | yes | contractor (net), author (fee) |
| Arbiter fee to arbiter | yes | no | arbiter (net) |
| Backer refunds, deposits returned, a fee the DAO ruled for | no | no | none |

The platform fee floor is `MIN_PLATFORM_FEE_BPS = 100` (1%), ceiling 50%. The fee rounds up, so no payout is too small to pay one. Since every REP-earning payout pays it, the floor is the minimum price of REP and makes wash trading (fund yourself, declare and be paid) cost real money (`test/security.test.js`). It also takes time: a project that pays its own backer can't close before the dispute window has passed, and during that window any member can propose a veto, which holds the payout. The immediate portion is the one payment that skips the window, so it earns nobody reputation: funding, signing and giving the work up mints nothing. Platform fees are sent straight to the Registry; `Economy.withdrawNative()` / `withdrawTokens()` (Timelock only) just sweep anything sent to the Economy itself into the Registry.

### Outcomes for locked funds

| Outcome | Contractor gets (gross, before fees) | Backers get back | Arbiter | Deposits |
|---------|-------------------------------------|------------------|---------|----------|
| Nobody disputes | `totalLocked` | 0 | none | none taken |
| `reimburse()` | 0 | all locked | none | none taken |
| Duration ends with no declaration | 0 | all locked | none | none taken |
| Disputes, not contested | the undisputed shares | disputed shares in full | none | backers' returned in full |
| Arbitration finalized at p% | the undisputed shares, plus `p%` of the disputed ones | `(100-p)%` of their disputed share | the fee (net of platform fee), or Registry if no ruling | backers get `(100-p)%` back, the contractor `p%` |
| Arbitration timeout | the undisputed shares | disputed shares in full | none | both sides' returned in full |
| `daoVeto()` after the window closed | the undisputed shares | disputed shares, less the platform fee | none (even if it already ruled) | both sides' returned in full |
| `daoVeto()` after signing, before the window closed | 0 | all locked, less the platform fee | none | backers' returned in full |
| `daoVeto()` before signing | n/a | everything, including immediate portions, less the platform fee | none | none taken |

On a veto the platform fee (kept as `vetoFeeBps`) is taken from every backer's refund and sent to the treasury at once, so a frivolous project still costs something. Immediate funds paid at signing are never clawed back. Every outcome refunds them only if the contract was never signed (`immediateReleased == 0`).

### Worked example

10,000 contributed by one backer, 20% immediate, `arbitrationFeeBps = 1000`, platform and author fees 1%.

At signing: locked 8,000; the contractor puts nothing down. Immediate 2,000 pays no platform fee, 20 author fee, 1,980 to the contractor, and earns nobody REP. The contractor then declares the work done.

| | Backer stays silent | Backer disputes, contractor doesn't contest | Backer disputes, contractor contests, ruling 60% |
|---|---|---|---|
| Backer's deposit | none | 800 | 800 |
| Contractor's deposit | none | none | 800 |
| Contractor escrow payout (gross) | 8,000 | 0 | 8,000 * 60% = 4,800 |
| Platform fee on it | 80 | 0 | 48 |
| Author fee on it | 79.20 | 0 | 47.52 |
| Contractor net (escrow) | 7,840.80 | 0 | 4,704.48 |
| Arbiter | 0 | 0 | 800 - 8 platform fee = 792 |
| Backer gets back | 0 | 8,000 + 800 | 8,000 * 40% + 800 * 40% = 3,520 |
| Contractor's deposit back | n/a | n/a | 800 * 60% = 480 |
| Backer spending (REP basis) | 8,000 | 0 | 4,800 + 480 = 5,280 |

## Reputation

The Economy keeps the ledger; `EconomyRepClaim` mints REP from it as a RepToken minter (granted on attach, revoked on detach).

- Earnings: each project calls `economy.updateEarnings(payee, net, token)` for the contractor's net, the author fee, and the arbiter's net, on every payout except the immediate portions at signing. Token is `NATIVE_CURRENCY` (`0xEeee...EEeE`) for native projects.
- Spending: projects call `registerBacker(backer)` on a backer's first contribution, which adds the project to `projectsAsBacker[backer]` once. `projectToken[project]` records its payment token. Each project exposes `spentBy(backer)`: the locked share that didn't come back plus the deposit that didn't (and what a veto kept of a refund), once the backer's share is settled (0 before). An immediate portion paid at signing is not spending. For a backer who didn't dispute that is when the dispute window closes; for one who did, when the project closes. `Economy.getUser()` sums `spentBy` over all backed projects per token, so spending accrues without the backer withdrawing, and withdrawing (`contributorSettled`) does not double count. A backer who withdraws before signing spends 0.
- The legacy `updateSpendings` callback and `spendings` mapping remain and are included in `getUser()`, but current projects do not call them.
- Claiming: `EconomyRepClaim.claim()` reads the caller's earnings per token (`earningsOf`, so no number of projects naming someone can make their claim unaffordable) and their spending project by project (`backedSpendings`), and mints `amount * parity / 1e18` for each unclaimed delta, where parity is the Registry value `jurisdiction.economy.parity.<lowercase token address>` (constitutional to change; the vault reads its own `jurisdiction.parity.<token>`). No parity set means no REP for that token. Watermarks are `claimedEarnings[user][token]` and `claimedOnProject[user][project]` on the claim contract, so each earning and spending counts once per Economy (`claimedSpendings[user][token]` totals the spending claimed per token); `claimable(user)` previews. Every backed project is read on each claim, so a member who backed more projects than one transaction can read claims with `claimRange(start, count)` over `Economy.backedCount(user)` (`claimableRange` previews); earnings are counted with every claim. Emits `ReputationClaimedFromEconomy(user, amount)`. See [registry-settings.md](registry-settings.md).

What a backer spends includes the part of their deposit a ruling took; refunds and immediate portions are excluded. All REP from projects therefore waits a dispute window.

## Economy contract

### Creating projects

```solidity
createProject(name, contractor, arbiter, termsHash, repo, description, duration) payable   // NativeProject
createERC20Project(name, contractor, arbiter, termsHash, repo, description, token, duration) // ERC20Project
```

- Caller needs `repToken.balanceOf(caller) >= projectThreshold` (REP balance, not votes). The DAO addresses and implementation must be set.
- `msg.value` on `createProject` becomes the author's locked contribution (0% immediate). ERC20 projects start unfunded.
- Pass `address(0)` for contractor and arbiter to start in Open; pass both to start in Pending. `duration` (seconds from signing) is required with both parties and ignored without them: an Open project gets it from `setParties`.
- The project takes the DAO's Timelock and Governor from the Economy when it is created.
- Emits `NewProject(contractAddress, projectName, contractor, arbiter, termsHash, repo, description, token)` (token is `address(0)` for native).
- Roles are indexed in `projectsAsAuthor`, `projectsAsContractor`, `projectsAsArbiter`; projects in `deployedProjects` and `isProjectContract`.

### Admin and governance

`onlyGovernance`: before `setDaoAddresses` the `admin` may call setters; after, only the Timelock. `admin` is the caller of `initialize` (`EconomySetup`, which clones the Economy and initializes it in the same transaction); `transferAdmin` only works before DAO addresses are set. `setDaoAddresses(timelock, registry, governor, repToken)` is admin-only and one-time. `EconomySetup(economyImpl, claimImpl, nativeImpl, erc20Impl, minCoolingOffPeriod)` holds the implementations (the Economy and EconomyRepClaim it clones, and the project implementations it hands the Economy) and the cooling-off minimum. `prepareInstallation(core, data)` applies the minimum (`setMinCoolingOffPeriod`, admin-only and only before the DAO addresses are set), decodes `EconomySetup.Params { arbitrationFeeBps, platformFeeBps, authorFeeBps, coolingOffPeriod, disputeWindow, projectThreshold, appealPeriod, contestWindow }`, sets the implementations it holds and those parameters, then sets the DAO addresses in the same transaction, so from then on only DAO proposals can change anything.

| Setter | Bounds | Default |
|--------|--------|---------|
| `setPlatformFee(bps)` | 100 to 5000 | 100 |
| `setAuthorFee(bps)` | at most 2500 | 100 |
| `setArbitrationFee(bps)` | at most 2500 | `initialize` argument |
| `setMinCoolingOffPeriod(s)` | admin only, before `setDaoAddresses`; raises `coolingOffPeriod` if below | 1 day |
| `setCoolingOffPeriod(s)` | at least `minCoolingOffPeriod`, at most `MAX_PERIOD` (365 days) | 1 day |
| `setDisputeWindow(s)` | above 0, at most `MAX_PERIOD` | 604800 (7 days) |
| `setContestWindow(s)` | above 0, at most `MAX_PERIOD` | 259200 (3 days) |
| `setProjectThreshold(n)` | none | 0 |
| `setAppealPeriod(s)` | at most `MAX_PERIOD` (365 days) | 604800 (7 days) |
| `setArbitrationTimeout(s)` | at most `MAX_PERIOD` (365 days) | 2592000 (30 days) |
| `setMaxImmediateBps(bps)` | 0 to 5000 | 2000 |
| `setImplementations(native, erc20)` | admin, before the handover only | unset |

A project fixes the fees and periods when its parties are named (see [Terms](#terms)), so these setters reach the projects that come after. Every period is at most `MAX_PERIOD`, so no timestamp plus a period can overflow.

**Payments that fail.** A project never lets a third party block a payout by refusing payment. The author's fee and the arbiter's fee (and the contractor's or a payee's share, when it isn't the caller) are sent with a gas limit (native) or as a try-transfer (ERC20); if the send fails (a contract that rejects payment, a blocklisted address), the amount is credited to `owed[payee]` and the payee takes it later with `claimOwed()`. The treasury is paid the same way, so a treasury that can't be paid (a token that blocklists it) never holds the parties' money; anyone can send it what it is owed with `payOwed(treasury)`. `setDaoAddresses` refuses a zero treasury.

**Tokens.** An ERC20 project accepts only tokens that deliver exactly the amount transferred: a token that charges a fee on transfer is refused wherever the project takes money (funding and deposits) ("Tokens that charge a fee on transfer are not supported"), since escrow must hold exactly what it owes. Zero-value transfers are skipped, for tokens that refuse them.

**Implementations.** The `NativeProject` and `ERC20Project` implementations lock themselves in their constructors; only their clones, initialized by the Economy, are projects. Details and proposal examples: [registry-settings.md](registry-settings.md).

### Views

`getConfig()` returns all addresses, parameters, implementations and project count. `getUser(addr)` returns earned tokens/amounts, spent tokens/amounts (including backed projects), and role lists. Each project has `getProjectDetails()`.

## Events

Economy: `NewProject`, `DaoAddressesSet`, `AdminTransferred`, `MinCoolingOffPeriodSet`, `PlatformFeeSet`, `AuthorFeeSet`, `ArbitrationFeeSet`, `CoolingOffPeriodSet`, `DisputeWindowSet`, `ContestWindowSet`, `ProjectThresholdSet`, `AppealPeriodSet`, `ArbitrationTimeoutSet`, `MaxImmediateBpsSet`, `InboundValue`.

Projects: `SetParties`, `TermsFixed(platformFeeBps, authorFeeBps, arbitrationFeeBps, disputeWindow, contestWindow, arbitrationTimeout, appealPeriod, duration, coolingOffPeriodEnds)`, `SendFunds(who, amount, immediateBps)`, `ContractSigned`, `ImmediateFundsReleased(contractor, net)`, `WorkDeclared(contractor, reviewEnds)`, `ShareDisputed(backer, amount, deposit)`, `UndisputedReleased(amount)`, `DisputeContested(contractor, deposit)`, `ProjectDisputed`, `DisputeUncontested(contractor, disputed)`, `DurationExpired(contractor)`, `ArbitrationDecision`, `DaoProposalRegistered(proposalId, overrule, heldUntil)`, `DaoOverruled`, `ArbitrationFinalized`, `VetoedByDao`, `ProjectClosed`, `ContractorPaid(contractor, net)`, `AuthorPaid`, `ContributorWithdrawn`, `PaymentOwed`, `OwedClaimed`, and on ERC20Project `OrphanedTokensSwept`.

## Tests

| File | Covers |
|------|--------|
| `test/project-sequence.test.js` | The sequence after signing, for both project types: declaring, the maximum duration, the dispute window, contesting and conceding, rulings at several splits, one backer deciding only their own share, terms fixed when the parties are named, vetoes at each point |
| `test/project-clock.test.js` | The steps the clock decides: a veto, an overrule or a withdrawal finds the project in the same place whether or not anyone took the step first |
| `test/project-solvency.test.js` | Every path to Closed with random backers, amounts and fees (fixed seeds): each backer gets exactly their part, every withdrawal succeeds in any order, only rounding dust stays |
| `test/project-ledger.test.js` | The ledger against the money that moved on every path: spending equals loss and never goes down, earnings equal receipts, nothing is created |
| `test/project-lifecycle.test.js` | Happy path (ERC20), dispute path (native), a dispute deciding one backer's share only, `projectThreshold` |
| `test/arbitration-accounting.test.js` | Every outcome's payouts, immediate release with disputes, multiple backers, zero leftover balance |
| `test/appeals.test.js` | Direct DAO overrule, finalize after window, late and early overrule rejected, silent-arbiter ruling, `receive()`, ERC20 sweep before and after payouts, refund of anything sent above a deposit |
| `test/backer-spending.test.js` | `spentBy`, no double counting, reimburse, pre-signing veto refund, one listing per backed project |
| `test/economy-rep-claim.test.js` | EconomyRepClaim: first claim, no double claim, incremental claims, earnings plus spendings, parity changes |
| `test/dao-proposal-hold.test.js` | Registered veto holds signing, a veto registered in the dispute window holds the payout, grace for unqueued proposals, overrule holds finalization and lands after the window, rejected registrations, cooling-off minimum |
| `test/projects-guards.test.js` | Payees that refuse payment (arbiter, author, contractor, the treasury), tokens that call back or charge a fee, period bounds, locked implementations, the REP claim's cost, ranges and pauses, the fee rounding up |
| `test/security.test.js` | Factory binding, court and tool appeal-window floor, platform fee floor, wash-trading cost |
