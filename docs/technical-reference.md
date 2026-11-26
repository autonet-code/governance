# Technical Reference

Per-contract API for the production suite: key functions, parameters, constants, events and access control. Signatures are taken from the current source. The core contracts and the module contracts are EIP-1167 clones: where a section shows `initialize(...)`, the implementation's constructor calls `_disableInitializers()`, and each clone is initialized in the transaction that creates it ([architecture.md](architecture.md#implementations-and-clones)). Autonet satellites are covered in [autonet.md](autonet.md); deployed addresses and scripts in [deployments.md](deployments.md); the threat model in [security.md](security.md).

- [Roles after deployment](#roles-after-deployment)
- [HomebaseDAO](#homebasedao) · [RepToken](#reptoken) · [Registry](#registry) · [Economy](#economy) · [EconomyRepClaim](#economyrepclaim) · [NativeProject / ERC20Project](#nativeproject--erc20project)
- [Factories](#factories) (JurisdictionFactory, modules) · [Debates](#debates)
- [Events](#events) · [Constants and defaults](#constants-and-defaults)

## Roles after deployment

| Contract | Privileged party after finalize | Notes |
|----------|----------------------------------|-------|
| TimelockController (`JurisdictionTimelock`) | `PROPOSER_ROLE`, `CANCELLER_ROLE`, `EXECUTOR_ROLE`: the governor (anyone may call the governor's `execute`). Factory's `DEFAULT_ADMIN_ROLE` revoked | All governance actions are timelock calls |
| RepToken | `admin` = timelock; `timelockAddress` set once at initialization (the timelock); `minters` and `slashers` granted by modules or proposals | See the old-factory caveat below |
| Registry | `owner` = timelock; `wrapper` = `address(0)`; `jurisdictionAddress` = the token | Old standard-factory DAOs have the factory as `wrapper` |
| Economy | `timelockAddress` set once by `setDaoAddresses` (inside `EconomySetup.prepareInstallation`); `admin` frozen | `economy` module |
| Projects | `daoTimelock`, `daoGovernor` copied at initialization | |

---

## HomebaseDAO

`contracts/Dao.sol`. OpenZeppelin Governor with `GovernorSettings`, `GovernorCountingSimple`, `GovernorVotes`, `GovernorVotesQuorumFraction`, `GovernorTimelockControl`, `GovernorSuperQuorum` (their `-Upgradeable` variants from `@openzeppelin/contracts-upgradeable` 5.4.0), plus early decision, options mode and constitutional proposals ([governance.md](governance.md)).

```solidity
function initialize(IVotes _token, TimelockControllerUpgradeable _timelock, string memory name,
                    uint48 minsDelay, uint32 minsVoting, uint256 pThreshold, uint8 qvrm,
                    address _launcher, uint256 _supermajorityBps) external initializer
```

`launcher` (the factory, which may approve option sources until the handover) is set once here.

- `supermajorityBps()` (5001..10000): the share of all REP at the snapshot a protected proposal needs. `setSupermajority(bps)`: governance only, and itself protected. Emits `SupermajoritySet(oldBps, newBps)`.
- `proposalSupermajority(proposalId)`: the threshold fixed for a protected proposal at `propose`, 0 for an ordinary one. Protected: any call to the timelock or the governor, any call to the token but `startPassiveEpoch`, `startDelegateEpoch` and `setDelegateBar`, and Registry edits of `jurisdiction.autonet.charter`, `jurisdiction.autonet.epoch_rules`, `jurisdiction.economy.rep_rate_bps`, `jurisdiction.autonet.rep_floor`, `jurisdiction.autonet.epoch_target_value`, `jurisdiction.autonet.epoch_ceiling_votes`, any key under `jurisdiction.parity.` and the daemons' contract addresses `jurisdiction.autonet.substrate`, `.rep_token`, `.tool_bond`, `.dao` and `.timelock`. `propose` emits `ProposalSupermajority(proposalId, bps)` for each protected proposal.

- `minsDelay`, `minsVoting` are **minutes**, multiplied by 60 into `GovernorSettings`. RepToken uses `CLOCK_MODE() == "mode=timestamp"`, so the governor's delay and period are seconds on-chain.
- `pThreshold`: votes needed to propose (18-decimal token units). `qvrm`: quorum percent of past total supply.
- Inherited API: `propose`, `castVote`, `castVoteWithReason`, `queue`, `execute`, `cancel`, `state`, `votingDelay`, `votingPeriod`, `quorum`, `proposalThreshold`, `proposalNeedsQueuing`. States: `Pending, Active, Canceled, Defeated, Succeeded, Queued, Expired, Executed`.

---

## RepToken

`contracts/RepToken.sol`. `ERC20Upgradeable, ERC20PermitUpgradeable, ERC20VotesUpgradeable`, 18 decimals, timestamp clock.

```solidity
function initialize(string name, string symbol, address payable _registryAddress, address _timelockAddress,
                    address[] initialMembers, uint256[] initialAmounts) external initializer   // admin = msg.sender
```

State: `admin`, `registryAddress` and `timelockAddress` (set once in `initialize`, no setter), `defaultDelegate`, `autoDelegateExempt[account]`, `minters[account]`, `slashers[account]`, `slashedCredit[slasher]`. RepToken has no Economy link; see [EconomyRepClaim](#economyrepclaim).

### Access control

| Function | Caller |
|----------|--------|
| `mint(address to, uint256 amount)` | `admin` or a `minters` entry |
| `mintDelegated(address to, uint256 amount)` | `admin` or a `minters` entry; makes `to` its own delegate first unless it already chose one |
| `burn(address from, uint256 amount)` | `admin` |
| `setAdmin(address newAdmin)` | `admin` (non-zero) |
| `setMinter(address account, bool allowed)` | `admin` or `timelockAddress` |
| `setSlasher(address account, bool allowed)` | `admin` or `timelockAddress` |
| `slash(address from, uint256 amount)`, `reassign(address to, uint256 amount)` | a `slashers` entry; `reassign` up to that slasher's `slashedCredit` |
| `setDefaultDelegate(address)` | `admin` or `timelockAddress`; `address(0)` disables |
| `setAutoDelegateExempt(address account, bool exempt)` | `admin` or `timelockAddress` |
| `setDelegateBar(uint16)` | `timelockAddress` only, `<= 10000` |
| `startPassiveEpoch`, `startDelegateEpoch` (`uint256 budget, address paymentToken`) | `timelockAddress` only |
| `transfer`, `transferFrom` | always revert `"RepToken: Reputation is non-transferable"` |
| `isTransferable` | always false, for readers that also follow older tokens |

> **Old-factory caveat.** `JurisdictionFactory` passes the DAO's timelock as `_timelockAddress`. Early builds of the removed standard factories passed `address(this)`, so DAOs created by those builds (including standard DAOs created on Shadownet before the 2026-10-12 redeploy) have the factory as their immutable `timelockAddress`. In those DAOs, functions gated to `timelockAddress` only (`startPassiveEpoch`, `startDelegateEpoch`, `setDelegateBar`) are unreachable; admin-or-timelock functions still work because `admin` is handed to the timelock. Economy DAOs always had the real timelock.

### Reward epochs

Two pools with their own budgets, numbered together. See [governance.md](governance.md).

| Item | Detail |
|------|--------|
| `startPassiveEpoch(uint256 budget, address paymentToken)` | Timelock only, `budget > 0`. Increments `currentRewardEpoch` and calls `Registry.earmarkFunds(rewardPurpose(id, token), budget, token)` |
| `startDelegateEpoch(uint256 budget, address paymentToken)` | The same, and fixes the epoch's `delegateBarBps` |
| `receivedWeight(address, uint256 timepoint) view` | Past votes, less the account's own balance if it delegated to itself, and less its Autonet owner's balance if that owner delegated to it (`SUBSTRATE_KEY`, current binding) |
| `rewardOf(uint256 epochId, address account) view` | At `startTimestamp - 1`. Passive: `pastBalance * budget / pastTotalSupply`. Delegate: `received * budget / pastTotalSupply` if `received` reaches the bar, else 0 |
| `claimReward(uint256 epochId)` | Once per epoch per account, non-zero; pays via `Registry.disburseEarmarked` |
| `rewardPurpose(uint256 epochId, address paymentToken) pure` | `keccak256(abi.encodePacked("REWARD", epochId, paymentToken))` |
| `delegateBarBps` | Default `100` (1% of all REP); up to `10000`. Set by `setDelegateBar` |
| `getRewardEpochStart(uint256)`, `pastDelegatee(address, uint256)` | Views (`IJurisdictionData`, plus the delegatee history) |
| Unclaimed remainder | `Registry.reclaimEarmarkedFunds(epochId, token)` after the next epoch starts plus `benefits.claim.gracePeriod` |

### Auto-delegation

On any receipt, if `defaultDelegate != 0`, the recipient is not the default delegate, is not exempt, and has no delegate, the recipient is delegated to `defaultDelegate` (`AutoDelegated`). A holder's own `delegate()` call is never reset.

---

## Registry

`contracts/Registry.sol`. Treasury (native, ERC20, ERC721) and string key-value store. `ReentrancyGuard`.

```solidity
function initialize(address _owner, address _wrapper) external initializer   // windowDuration = 7 days
```

| Function | Caller | Notes |
|----------|--------|-------|
| `editRegistry(string key, string value)` | `owner` or `wrapper` | Emits `RegistryUpdated` |
| `batchEditRegistry(string[] keys, string[] values)` | `owner` or `wrapper` | `RegistryUpdated` per key |
| `getRegistryValue(string)`, `getAllKeys()`, `getAllValues()` | anyone | |
| `setJurisdictionAddress(address)` | `owner` or `wrapper` | Once: the factory sets it to the token at creation |
| `transferOwnership(address)` | `owner` | Once: the factory's handover to the Timelock; reverts afterwards |
| `transferETH(address payable to, uint256 amount)` | `owner` | `nonReentrant`, unreserved balance only, metered |
| `transferERC20(address token, address to, uint256 amount)` | `owner` | `nonReentrant`, unreserved, metered |
| `transferERC721(address token, address to, uint256 tokenId)` | `owner` | Unmetered |
| `earmarkFunds(bytes32 purpose, uint256 amount, address token)` | `owner` or `jurisdictionAddress` | Cannot exceed unreserved balance; purpose bound to one token |
| `withdrawEarmarkedFunds(bytes32 purpose, uint256 amount)` | `owner` | Releases the reservation (funds stay); not for reward earmarks |
| `disburseEarmarked(address recipient, uint256 amount, bytes32 purpose, address token)` | `jurisdictionAddress` | `nonReentrant`, metered |
| `reclaimEarmarkedFunds(uint256 epochId, address paymentToken)` | `owner` | After the epoch's `rewardGrace` (fixed at its start, at least 30 days) from the next epoch's start |
| `setSpendCap(address token, uint256 cap)` | `owner` | `0` = unmetered (default) |
| `setWindowDuration(uint256)` | `owner` | Default `7 days`, `> 0` and at most `MAX_WINDOW_DURATION` (365 days) |
| `remainingInWindow(address token) view` | anyone | `type(uint256).max` if unmetered |

Spend guard: a fixed (not sliding) window per token. Worst case across a boundary is 2x the cap; size caps at half the tolerable burst. `NATIVE_TOKEN = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`. Configuration keys are listed in [registry-settings.md](registry-settings.md).

---

## Economy

`contracts/Economy.sol`. Deploys project clones (`Clones.clone`) and keeps the earnings/spendings ledgers that RepToken reads.

```solidity
function initialize(uint _arbitrationFeeBps) external initializer   // admin = msg.sender (EconomySetup)
```

### Admin and governance handover

```solidity
modifier onlyGovernance() {
    if (timelockAddress == address(0)) require(msg.sender == admin, "Protected");
    else                               require(msg.sender == timelockAddress, "Protected");
}
```

- Before `setDaoAddresses`, `admin` (`EconomySetup`) configures. After it, only the timelock can; `admin` is inert.
- `transferAdmin(address newAdmin)`: only while `timelockAddress == 0` and only by `admin`. Emits `AdminTransferred`.
- `setDaoAddresses(address _timelock, address _registry, address _governor, address _repToken)`: `admin` only, once, `_timelock != 0`. Emits `DaoAddressesSet`.
- `setMinCoolingOffPeriod(uint)`: only while `timelockAddress == 0` and only by `admin` (`EconomySetup` applies its immutable `minCoolingOffPeriod`). Default 1 day; raises `coolingOffPeriod` if below. Emits `MinCoolingOffPeriodSet`. The DAO can't lower it.

### Governed setters (`onlyGovernance`)

| Function | Bounds | Event |
|----------|--------|-------|
| `setImplementations(address _native, address _erc20)` | admin, before the handover only | none |
| `setPlatformFee(uint)` | `MIN_PLATFORM_FEE_BPS (100) <= x <= MAX_PLATFORM_FEE_BPS (5000)` | `PlatformFeeSet` |
| `setAuthorFee(uint)` | at most `MAX_AUTHOR_FEE_BPS` (2500) | `AuthorFeeSet` |
| `setArbitrationFee(uint)` | at most `MAX_ARBITRATION_FEE_BPS` (2500) | `ArbitrationFeeSet` |
| `setCoolingOffPeriod(uint)` | at least `minCoolingOffPeriod` ("Cooling-off below the minimum") | `CoolingOffPeriodSet` |
| `setDisputeWindow(uint)` | above 0, at most `MAX_PERIOD` | `DisputeWindowSet` |
| `setContestWindow(uint)` | above 0, at most `MAX_PERIOD` | `ContestWindowSet` |
| `setProjectThreshold(uint)` | none | `ProjectThresholdSet` |
| `setAppealPeriod(uint)` | at most `MAX_PERIOD` (365 days) | `AppealPeriodSet` |
| `setArbitrationTimeout(uint)` | at most `MAX_PERIOD` (365 days) | `ArbitrationTimeoutSet` |
| `setMaxImmediateBps(uint)` | `<= 5000` | `MaxImmediateBpsSet` |

### Proposal lifecycle

```solidity
function proposalLifecycle() public view returns (uint) // governor.votingDelay() + votingPeriod() + timelock.getMinDelay()
```

It calls the `ProposalLifecycle` library (`contracts/ProposalLifecycle.sol`), which ContentCourt also uses for its appeal floor: `appealWindow() = max(appealPeriod, total(governor, timelock) + APPEAL_BUFFER)`, since its verdicts can't hold for a proposal. Projects and ToolBond use their periods as set and hold instead (below). Unreadable targets count as 0.

### Projects and ledgers

| Function | Caller | Notes |
|----------|--------|-------|
| `createProject(string name, address contractor, address arbiter, string termsHash, string repo, string description, uint duration) payable` | REP balance `>= projectThreshold` | Native clone; `msg.value` is the author's locked contribution. `duration` (seconds from signing) is required when both parties are named, ignored otherwise |
| `createERC20Project(..., string description, address tokenAddress, uint duration)` | same | ERC20 clone |
| `updateEarnings`, `updateSpendings`, `registerBacker`, `registerProjectRoles` | project clones only (`isProjectContract`) | |
| `getUser(address) view` | anyone | Earnings, spendings (recorded plus `spentBy` on the projects backed), role lists |
| `ledgerOf(address) view` | anyone | Earnings and spendings per token |
| `earningsOf(address) view`, `recordedSpendingsOf(address) view`, `backedCount(address) view`, `backedSpendings(address, uint start, uint count) view` | anyone | What the REP claim reads: earnings per token, and spending project by project, in ranges |
| `getConfig() view`, `getNumberOfProjects() view` | anyone | |
| `withdrawNative()`, `withdrawTokens(address)` | timelock | Sweep stray funds to the Registry |

---

## EconomyRepClaim

`contracts/EconomyRepClaim.sol`. One per Economy, cloned and initialized by `EconomySetup` and granted RepToken minter rights when the `economy` module is attached (revoked on detach). Registry key `jurisdiction.economy.rep_claim`.

```solidity
function initialize(address _economy, address _repToken, address payable _registry) external initializer
function claim() external returns (uint256 amount)
function claimRange(uint256 start, uint256 count) external returns (uint256 amount)  // spending on backed projects [start, start + count)
function claimable(address user) external view returns (uint256 amount)
function claimableRange(address user, uint256 start, uint256 count) public view returns (uint256 amount)
mapping(address => mapping(address => uint256)) public claimedEarnings;   // [user][token]
mapping(address => mapping(address => uint256)) public claimedOnProject;  // [user][project]
mapping(address => mapping(address => uint256)) public claimedRecorded;   // [user][token], spending written to the ledger directly
mapping(address => mapping(address => uint256)) public claimedSpendings;  // [user][token], total spending claimed, for display
```

`claim()` reads the caller's earnings per token (`Economy.earningsOf`) and their spending on each project they backed (`Economy.backedSpendings`), and mints REP (`RepToken.mint`) for the unclaimed delta of each, priced by the Registry key `jurisdiction.parity.<token>` (constitutional):

```
rep = amount * parity / 1e18        (PARITY_ONE = 1e18; missing or 0 parity = no REP)
```

The watermark advances even when parity is missing. It doesn't advance for a token whose parity isn't a plain number (that token is skipped until the value is fixed), and nothing is taken while `jurisdiction.economy.rep_rate_bps` is 0 or not a plain number (a pause loses nothing). See [autonet.md](autonet.md#parity-one-registry-key-one-formula) for how parity values encode decimals. Emits `ReputationClaimedFromEconomy(user, amount)`.

---

## NativeProject / ERC20Project

`contracts/ProjectBase.sol` holds the escrow and all its rules; `contracts/NativeProject.sol` and `contracts/ERC20Project.sol` inherit it and add only how money moves (`_collect`, `_send`, `_pay`, `_currency`). Escrow clones, initialized by the Economy, which they read the DAO's Timelock and Governor from. ERC20Project uses `SafeERC20` for all token movements. Neither inherits `ReentrancyGuard`; state is updated before every external transfer.

Stages: `Open (0), Pending (1), Ongoing (2), Review (3), Dispute (4), Appealable (5), Closed (6)`.

```solidity
struct Terms { uint16 platformFeeBps; uint16 authorFeeBps; uint16 arbitrationFeeBps; uint40 disputeWindow;
               uint40 contestWindow; uint40 arbitrationTimeout; uint40 appealPeriod; uint40 duration; }
Terms public terms;                 // fixed when the parties are named
uint public deadline;               // signing time + duration
uint public reviewEnds;             // end of the dispute window
mapping(address => bool) public disputing;  mapping(address => uint) public depositOf;
uint public totalDisputed;          // locked funds under dispute
uint public arbitrationFee;         // the arbiter's fee: the disputing backers' deposits
uint public contractorDeposit;      // what the contractor put down to contest
bool public reviewSettled;          // the undisputed shares became the contractor's
bool public feeCharged;             // a ruling divided the arbiter fee
```

| Function | Caller | Stage | Notes |
|----------|--------|-------|-------|
| `setParties(address contractor, address arbiter, string termsHash, uint duration)` | author | Open | Fixes `terms` (emits `TermsFixed`) and starts cooling-off = `coolingOffPeriod()`. Parties named at creation get the same. `0 < duration <= MAX_DURATION` (100 years) |
| `sendFundsWithImmediate(uint immediateBps)` payable / `(uint256 amount, uint immediateBps)` | anyone | Open, Pending | `immediateBps <= maxImmediateBps` |
| `sendFunds()` payable / `sendFunds(uint256 amount)` | anyone | Open, Pending | 0% immediate |
| `signContract()` | contractor | Pending, after cooling-off, not held | Not payable: the contractor puts nothing down. Sets `deadline`; releases immediate funds with fees |
| `declareDone()` | contractor | Ongoing, until `deadline` | Review; `reviewEnds = now + disputeWindow`. Emits `WorkDeclared` |
| `reimburse()` | contractor | Ongoing | Closes; backers take everything back |
| `closeExpired()` | anyone | Ongoing, strictly after `deadline` | Closes; backers take everything back. Emits `DurationExpired` |
| `dispute()` payable | backer with locked funds | Review, until `reviewEnds`, once | Deposit `locked * arbitrationFeeBps / 10000` (native: as value, excess refunded; ERC20: pulled, no value accepted). Emits `ShareDisputed` |
| `reviewOver() view`, `contestDeadline() view` | anyone | | Window closed and not held; `max(reviewEnds, heldUntil) + contestWindow` |
| `closeReview()` | anyone | Review, once `reviewOver()` | Credits the undisputed shares to the contractor (`UndisputedReleased`); closes if nothing was disputed, or after `contestDeadline` (`DisputeUncontested`) |
| `contest()` payable | contractor | Review, once `reviewOver()`, until `contestDeadline` | Deposit `arbitrationFee`; Dispute; `arbitrationDeadline = now + arbitrationTimeout`. Emits `DisputeContested`, `ProjectDisputed` |
| `arbitrate(uint256 percent, string rulingHash)` | arbiter | Dispute, until `arbitrationDeadline` | Opens the appeal window (`appealEnds = now + appealPeriod`) |
| `registerDaoProposal(address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash)` | anyone | Pending until `coolingOffPeriodEnds`, Ongoing until `deadline`, Review until `reviewEnds`, Dispute until `arbitrationDeadline`, Appealable until `appealEnds` | Checks via `governor.hashProposal` that the proposal is live and calls `daoVeto` or `daoOverrule` on this project; raises `heldUntil`. Emits `DaoProposalRegistered(proposalId, overrule, heldUntil)` |
| `daoOverrule(uint256 percent, string rulingHash)` | timelock | Appealable inside the window (or later, while the hold of an overrule registered in Dispute or Appealable lasts: `overruleFiled`), or Dispute after `appealPeriod` and until `arbitrationDeadline` (or while a hold lasts) | Advances the project by the clock first, so a ruling past appeal or a timed-out dispute is found closed |
| `finalizeArbitration()` | anyone | Appealable after window, not held | |
| `arbitrationPeriodExpired()` | anyone | Dispute after `arbitrationDeadline`, not held | Closes: disputed shares and both sides' deposits go back |
| `daoVeto()` | timelock | any but Closed | Refund of what the project still holds for backers (everything before the dispute window has closed, the disputed shares after it; immediate if unsigned), less the platform fee, which goes to the Registry at once (`vetoFeeBps`); deposits back in full. Does nothing once the project has run its course by the clock |
| `withdrawAsContractor()` | contractor | once `availableToContractor > 0` | Pays with fees; settles the window on the way in if it has closed |
| `withdrawAsContributor()` | backer | Open, Pending, Closed | Full refund pre-signing; settlement once after close (contribution and deposit); closes an uncontested project on the way in |
| `claimOwed()`, `payOwed(address payee)` | a payee the project couldn't pay; anyone | any | Pays `owed[payee]` to the payee |
| `sweepOrphanedTokens(address)` | timelock | any | ERC20Project only; sends the balance above `escrowed` to the Registry |
| `spentBy(address) view`, `getProjectDetails() view` | anyone | | |
| `heldByDao() view`, `heldUntil() view` | anyone | | Whether a hold is in force; when it ends |

Holds (`contracts/DaoProposalHold.sol`): until `heldUntil`, `signContract`, `finalizeArbitration` and `arbitrationPeriodExpired` revert with "A DAO proposal about this project is pending", and `reviewOver()` stays false, so the undisputed shares aren't paid and the contractor can't contest yet. Registration needs the proposal live (Pending or Active, Succeeded until `proposalDeadline + GRACE`, Queued until `eta + GRACE`; `GRACE = 1 days`) and sets `heldUntil` to at least `proposalDeadline + GRACE + minDelay + GRACE`, or `eta + GRACE` once queued. ToolBond has the same per round: `registerDaoProposal(bytes32 digest, uint256 epoch, ...)` while Cooling and until `appealEnds`, for a proposal calling `daoOverrule(digest, epoch, harm)` on it, and `heldUntil(digest, epoch)`. The indexer registers proposals on `ProposalCreated` (`INDEXER_RELAYER_KEY`, gas only); anyone can if it is down.

Fees on every reputation-accruing payout (`_payWithFees`): platform fee to the Registry first, then author fee (contractor payouts only), then the net to the payee; author and payee earnings are recorded in the Economy. Arbiter payouts pay the platform fee but no author fee. If the arbiter never ruled, the fee goes to the Registry. The fees are the project's own (`terms`), not the Economy's current ones. The platform fee rounds up. A payment the Registry can't receive is credited to `owed` like any other payee's.

`withdrawAsContractor`, `withdrawAsContributor`, `daoVeto` and `daoOverrule` first advance the project to where the clock already put it (`closeExpired`, `closeReview`, `arbitrationPeriodExpired` or `finalizeArbitration`, when anyone could call it), so no outcome depends on who called first.

A ruling of `percent` gives the contractor `totalDisputed * percent / 100`, each disputing backer `locked * (100 - percent) / 100` and `deposit * (100 - percent) / 100`, and the contractor `contractorDeposit * percent / 100` back; every division rounds down.

---

## Factories

### JurisdictionFactory

`contracts/factories/JurisdictionFactory.sol`. Creates every DAO (Firestore `jurisdictionFactory`). Flow and rationale: [architecture.md](architecture.md#jurisdictionfactory), [modules.md](modules.md).

```solidity
struct CoreParams {
    string name; string symbol; string description;
    address[] initialMembers;
    uint256[] initialAmounts;
    uint48 votingDelay;          // minutes
    uint32 votingPeriod;         // minutes
    uint256 proposalThreshold;
    uint8 quorumFraction;        // percent of supply
    uint256 executionDelay;      // seconds (timelock min delay), at most type(uint32).max
    uint256 supermajorityBps;    // constitutional bar, 5001..10000; 0 = DEFAULT_SUPERMAJORITY_BPS (6667)
}
struct ModuleRef { IModuleSetup setup; uint256 id; }

constructor(address _timelockImplementation, address _registryImplementation, address _tokenImplementation,
            address _governorImplementation, ModuleProcessor _processor)   // immutables of the same names, and processor

function deploy(CoreParams calldata, string[] calldata keys, string[] calldata values) external returns (Core memory)
function deployCore(CoreParams calldata) public returns (Core memory)
function finalize(Core memory core, ModuleRef[] memory modules, string[] calldata keys, string[] calldata values) public
function pendingOf(address registry) external view returns (address originator, Core memory core)
```

- `deployCore`: clones each implementation (EIP-1167) and initializes it in the same transaction: Timelock (admin = factory), Registry (owner = factory, no wrapper), token (RepToken with `timelockAddress` = the Timelock, admin = factory), Governor (`launcher` = factory, `supermajorityBps` or `DEFAULT_SUPERMAJORITY_BPS`), then `setJurisdictionAddress(token)`. Records the pending core under its Registry, bound to `msg.sender`. Emits `CoreDeployed`.
- `finalize`: originator only. Writes `keys`/`values`, then for each module in order runs `ModuleProcessor.checkInstall`, executes its `install` actions (only against this token or Registry), writes its entries and emits `ModuleAttached`. Then token admin and Registry ownership to the timelock, governor gets `PROPOSER_ROLE`, `CANCELLER_ROLE` and `EXECUTOR_ROLE`, factory admin role revoked. Emits `NewDaoCreated` and deletes the pending entry.
- `deploy`: `deployCore` plus `finalize` with no modules.
- Errors: `BadParams` (member and amount lengths differ, or `executionDelay > type(uint32).max`), `NotPending`, `NotOriginator`, `WrongCore`, `ForeignTarget(target)`, `ActionFailed(index)`.

### Modules

`contracts/modules/`. Concepts, checks and the module table: [modules.md](modules.md).

```solidity
struct Core { address payable registry; address timelock; address token; address governor; }
struct Action { address target; bytes data; }
struct Dependency { string name; address module; }
struct Prepared { address module; address[] helpers; Action[] install; Action[] uninstall;
                  string[] registryKeys; string[] registryValues; Dependency[] dependencies; }

// IModuleSetup (ModuleSetup implements it)
function moduleName() external view returns (string memory);
function prepareInstallation(Core calldata core, bytes calldata data) external returns (uint256 id);
function installationOf(uint256 id) external view returns (Core memory core, Prepared memory p);
function lastPreparedBy(address preparer) external view returns (uint256);
function installations() external view returns (uint256);

// ModuleProcessor (no state, no rights)
function checkCore(Core memory c) public view;   // also: the timelock grants the governor PROPOSER_ROLE
function checkInstall(IModuleSetup setup, uint256 id, address registry) public view returns (Core memory, Prepared memory);
function requireAttachable(IModuleSetup setup, uint256 id) public view returns (Core memory, Prepared memory);
function requireDetachable(IModuleSetup setup, uint256 id) public view returns (Core memory, Prepared memory);
function attachedModule(address registry, string memory name) public view returns (bool, address);
function installCalls(IModuleSetup setup, uint256 id) external view returns (address[] targets, uint256[] values, bytes[] calldatas);
function uninstallCalls(IModuleSetup setup, uint256 id) external view returns (address[] targets, uint256[] values, bytes[] calldatas);
```

The first action of every attach (detach) proposal the processor builds calls back `requireAttachable` (`requireDetachable`), so its checks hold when the proposal executes: of two attach proposals for one module the second reverts, and a stale detach can't clear a later installation's entries.

- `ModuleRepo(name, maintainer)`: `createVersion(release, setup, buildMetadata, releaseMetadata)` (owner), `updateReleaseMetadata`, `getVersion(release, build)`, `latestVersion()`, `versionOf(setup)`, `isPublished(setup)`.
- `ModuleCatalog`: `register(repo)`, `remove(name)` (owner, the curator), `names()`, `isPublished(setup)`.
- Setups: `EconomySetup(economyImpl, claimImpl, nativeProjectImpl, erc20ProjectImpl, minCoolingOffPeriod)` (deploy scripts pass 60 s on chain 31337, 1 day elsewhere) with `data = abi.encode(EconomySetup.Params)` and `claimOf(id)`; `ContentCourtSetup(courtImpl)` with `data = abi.encode(ContentCourt.Params)`; `AutonetSetup(substrateImpl, serviceRegistryImpl, paymentChannelImpl, anchorElectionImpl, toolBondImpl, repClaimImpl)` (each launch's Substrate is an ERC-1967 proxy to `substrateImpl`, the rest clones) with `data = abi.encode(AutonetParams, ToolBond.Params)` and `deploymentOf(id)` ([autonet.md](autonet.md#genesis-autonetsetup)). Each `*Impl` is an implementation the setup clones (or, for the Substrate, proxies to) and initializes in `prepareInstallation`.
- No published module declares a dependency; `Dependency` and the checks below are there for future modules.
- ModuleProcessor errors: `NotPublished`, `WrongCore`, `NotAJurisdiction`, `AlreadyAttached`, `NotAttached`, `MissingDependency(name)`, `HasDependents(name)`.

### Implementations and CloneMaker

| Contract | Notes |
|---------|----------|
| `JurisdictionTimelock` | `contracts/JurisdictionTimelock.sol`. OpenZeppelin `TimelockControllerUpgradeable`; `initialize(uint256 minDelay, address[] proposers, address[] executors, address admin)` |
| `Registry`, `RepToken`, `HomebaseDAO` | The other three core implementations (signatures above) |
| `CloneMaker` | `contracts/CloneMaker.sol`, for scripts and tests. `cloneAndCall(implementation, data)` clones and runs `data` (the `initialize` call) in one transaction (`CallFailed(reason)` on failure); `clone(implementation)` leaves initialization to the caller, for local use only. Both emit `Cloned(instance)`. `scripts/lib/clone.js` uses `cloneAndCall` for `deploy-autonet-rep-claim.js` |

---

## Debates

Debates are a jurisdiction's non-executive consensus tool, and there is no debates contract. A debate is opened by an ordinary proposal whose action writes `debates.<id>` = `open` to the DAO's registry, with the title and thesis in the proposal's description, and retired by a proposal that clears the entry. Arguments and stakes are EIP-712 messages signed by members (no gas), checked by the werule indexer against the chain (signature, voting power at least the proposal threshold, a budget of 100% of the author's voting power per debate) and published with the DAO's data. Scores are floored at zero, so a refuted argument stops counting without pushing its parent the other way. Specification: [DEBATES.md](https://github.com/EightRice/werule-indexer/blob/master/DEBATES.md).

## Events

```solidity
// Factories
event NewDaoCreated(address indexed dao, address token, address[] initialMembers, uint256[] initialAmounts,
    string name, string symbol, string description, uint256 executionDelay, address registry,
    string[] keys, string[] values);
event CoreDeployed(address indexed originator, address registry, address timelock, address token,
    address indexed governor);                                                                 // JurisdictionFactory
event ModuleAttached(address indexed governor, string name, address setup, uint256 id);       // JurisdictionFactory

// Modules
event InstallationPrepared(uint256 indexed id, address indexed registry, address indexed preparer, address module); // setups
event VersionCreated(uint8 release, uint16 build, address indexed setup, string buildMetadata);                    // ModuleRepo
event ReleaseMetadataUpdated(uint8 release, string releaseMetadata);                                               // ModuleRepo
event RepoRegistered(string name, address repo); event RepoRemoved(string name, address repo);                     // ModuleCatalog

// Economy
event NewProject(address indexed contractAddress, string projectName, address contractor, address arbiter,
    string termsHash, string repo, string description, address token);   // token = address(0) for native
event DaoAddressesSet(address timellock, address registry, address governor, address repToken);
event AdminTransferred(address newAdmin); event MinCoolingOffPeriodSet(uint newMin);
event PlatformFeeSet(uint); event AuthorFeeSet(uint); event ArbitrationFeeSet(uint);
event CoolingOffPeriodSet(uint); event DisputeWindowSet(uint); event ContestWindowSet(uint);
event ProjectThresholdSet(uint); event AppealPeriodSet(uint); event ArbitrationTimeoutSet(uint);
event MaxImmediateBpsSet(uint); event InboundValue();

// Projects
event SetParties(address _contractor, address _arbiter, string _termsHash);
event TermsFixed(uint platformFeeBps, uint authorFeeBps, uint arbitrationFeeBps, uint disputeWindow,
    uint contestWindow, uint arbitrationTimeout, uint appealPeriod, uint duration, uint coolingOffPeriodEnds);
event SendFunds(address who, uint256 howMuch, uint256 immediateBps);
event ContractSigned(address contractor);
event ImmediateFundsReleased(address contractor, uint256 amount);
event WorkDeclared(address indexed contractor, uint256 reviewEnds);
event ShareDisputed(address indexed backer, uint256 amount, uint256 deposit);
event UndisputedReleased(uint256 amount);
event DisputeContested(address indexed contractor, uint256 deposit);
event DisputeUncontested(address indexed contractor, uint256 disputed);
event DurationExpired(address indexed contractor);
event ProjectDisputed(address by);
event ArbitrationDecision(address arbiter, uint256 percent, string rulingHash);
event DaoProposalRegistered(uint256 indexed proposalId, bool overrule, uint256 heldUntil);
event ArbitrationFinalized(address indexed finalizer);
event DaoOverruled(address indexed timelock, uint256 percent, string rulingHash);
event VetoedByDao(address indexed timelock);
event ContractorPaid(address contractor, uint256 amount);
event AuthorPaid(address author, uint256 amount);
event ContributorWithdrawn(address contributor, uint256 amount);
event PaymentOwed(address indexed payee, uint256 amount); event OwedClaimed(address indexed payee, uint256 amount);
event ProjectClosed(address by);
event OrphanedTokensSwept(address indexed token, uint256 amount);      // ERC20Project only

// RepToken (plus ERC20Votes DelegateChanged / DelegateVotesChanged)
event NewRewardEpoch(uint256 indexed epochId, RewardPool pool, uint256 budget, address indexed paymentToken, uint16 delegateBarBps);
event RewardClaimed(address indexed account, uint256 indexed epochId, uint256 amount);
event DelegateBarSet(uint16 delegateBarBps);
event DefaultDelegateUpdated(address indexed previous, address indexed current);
event AutoDelegateExemptSet(address indexed account, bool exempt);
event MinterSet(address indexed account, bool allowed);
event SlasherSet(address indexed account, bool allowed);
event Slashed(address indexed slasher, address indexed from, uint256 amount);
event Reassigned(address indexed slasher, address indexed to, uint256 amount);
event AutoDelegated(address indexed account, address indexed delegatee);

// EconomyRepClaim
event ReputationClaimedFromEconomy(address indexed user, uint256 amount);

// Registry
event RegistryUpdated(string key, string value);
event ReceivedETH(address indexed from, uint256 amount);
event ReceivedERC721(address indexed from, address indexed token, uint256 tokenId);
event TransferredETH(address indexed to, uint256 amount);
event TransferredERC20(address indexed token, address indexed to, uint256 amount);
event TransferredERC721(address indexed token, address indexed to, uint256 tokenId);
event JurisdictionAddressSet(address indexed jurisdiction);
event FundsEarmarked(bytes32 indexed purpose, uint256 amount);
event EarmarkedFundsWithdrawn(bytes32 indexed purpose, uint256 amount);
event EarmarkedFundsDisbursed(address indexed recipient, bytes32 indexed purpose, uint256 amount);
event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
event SpendCapSet(address indexed token, uint256 maxPerWindow);
event WindowDurationSet(uint256 windowDuration);
event SpendWindowReset(address indexed token, uint256 windowStart);

// Governor (OpenZeppelin): ProposalCreated, VoteCast, VoteCastWithParams, ProposalQueued,
// ProposalExecuted, ProposalCanceled
```

---

## Constants and defaults

| Constant | Value | Where |
|----------|-------|-------|
| `MIN_PLATFORM_FEE_BPS` / `MAX_PLATFORM_FEE_BPS` | `100` (1%) / `5000` (50%) | Economy |
| `MAX_AUTHOR_FEE_BPS` / `MAX_ARBITRATION_FEE_BPS` | `2500` (25%) each | Economy |
| `APPEAL_BUFFER` | `2 days`, added to the proposal lifecycle for the court's `appealWindow()` | ProposalLifecycle |
| `GRACE` | `1 days`, DAO proposal holds | DaoProposalHold |
| `NATIVE_CURRENCY` / `NATIVE_TOKEN` | `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` | Economy / Registry |
| `MAX_DELEGATE_SHARE_BPS` | `2500` | RepToken |
| `PARITY_ONE` | `1e18` | EconomyRepClaim |

Economy defaults, set in `initialize` (`EconomySetup` sets all but `maxImmediateBps` from its `Params`, the arbitration fee through `initialize`):

| Parameter | Default |
|-----------|---------|
| `arbitrationFeeBps` | `initialize` argument |
| `platformFeeBps` | 100 (1%) |
| `authorFeeBps` | 100 (1%) |
| `minCoolingOffPeriod` | 1 day (set by `EconomySetup` before hand-over) |
| `coolingOffPeriod` | 1 day (at least `minCoolingOffPeriod`) |
| `disputeWindow` | 7 days |
| `contestWindow` | 3 days |
| `projectThreshold` | 0 |
| `appealPeriod` | 7 days |
| `arbitrationTimeout` | 30 days |
| `maxImmediateBps` | 2000 (20%) |
| RepToken `delegateBarBps` | 100 (1% of all REP) |
| Registry `windowDuration` | 7 days; caps default to 0 (unmetered) |
