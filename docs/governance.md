# Governance

How a jurisdiction governs itself: the Governor, its Timelock, the RepToken that carries voting power, reward epochs, and the Registry that holds the treasury and configuration. For how these contracts are deployed and wired together, see [architecture.md](architecture.md). For function-level API detail, see [technical-reference.md](technical-reference.md).

Sources: `contracts/Dao.sol`, `RepToken.sol`, `Registry.sol`, `IJurisdictionData.sol`, `IAdminToken.sol`, `contracts/factories/`. Behaviour described here is exercised by `test/dao-governance*.test.js`, `test/reward-epochs.test.js`, `test/default-delegate.test.js`, `test/treasury-spend-guard.test.js` and `test/security.test.js`.

## Contracts at a glance

| Contract | Role | Controlled by (after deployment) |
|---|---|---|
| `HomebaseDAO` (`Dao.sol`) | OpenZeppelin 5.x Governor: proposals and votes | Itself (settings changes go through proposals) |
| `TimelockController` (OZ, as `JurisdictionTimelock`) | Executes passed proposals after a delay; the jurisdiction's identity on-chain | Governor is the only proposer; anyone may execute |
| `RepToken` | ERC20Votes reputation token, reward epochs, minters and slashers | `admin` = Timelock, plus `timelockAddress` for epoch functions |
| `Registry` | Treasury (native, ERC20, ERC721), key/value config, earmarks, spend cap | `owner` = Timelock |

Every governance action follows the same path: **propose, vote, queue, execute**. The Timelock is the `msg.sender` of every executed action, so anything gated to "the DAO" is gated to the Timelock address.

## The Governor (`HomebaseDAO`)

`HomebaseDAO` composes these OpenZeppelin extensions. Its custom logic is early decision (step 5 below), options mode and constitutional proposals (below):

| Extension | Effect |
|---|---|
| `GovernorSettings` | `votingDelay`, `votingPeriod`, `proposalThreshold`, changeable later by proposal; the threshold is at least 1 (`InvalidProposalThreshold`), at creation and after, so proposing (and posting in a debate) always takes membership |
| `GovernorCountingSimple` | Against (0), For (1), Abstain (2) |
| `GovernorVotes` | Voting power from the token's `IVotes` checkpoints |
| `GovernorVotesQuorumFraction` | Quorum as a percentage of total supply at the snapshot |
| `GovernorTimelockControl` | Passed proposals are queued in and executed by the Timelock |
| `GovernorSuperQuorum` | Early success once For reaches `max(quorum, half of supply + 1)`; early defeat (custom) once Against reaches half |

The extensions are OpenZeppelin's `-Upgradeable` variants, because each DAO's governor is a clone of one implementation and runs no constructor (see [architecture.md](architecture.md#implementations-and-clones)); the clone is not upgradeable. Initializer, called by `JurisdictionFactory` in the transaction that creates the clone:

```solidity
HomebaseDAO.initialize(
    IVotes _token,                 // RepToken
    TimelockControllerUpgradeable _timelock,
    string memory name,
    uint48 minsDelay,              // voting delay, MINUTES (converted to seconds)
    uint32 minsVoting,             // voting period, MINUTES (converted to seconds)
    uint256 pThreshold,            // votes needed to propose (token base units)
    uint8 qvrm,                    // quorum numerator, out of 100
    address _launcher,             // the factory, which may approve option sources until the handover
    uint256 _supermajorityBps      // share of all REP a constitutional proposal needs, 5001..10000
)
```

**Clock.** Both token types use `CLOCK_MODE() = "mode=timestamp"`, so every snapshot, delay and period is in seconds of `block.timestamp`, not block numbers.

### Proposal lifecycle

```
            propose()                    votingDelay elapses
  ------------------------> Pending ---------------------------> Active
                              |                                    |
                    cancel()  |                     votingPeriod   |
                (proposer,    v                       elapses      v
                 Pending only) Canceled          +-----------------+-----------------+
                                                 |                                   |
                                     quorum met AND For > Against           otherwise
                                                 v                                   v
                                             Succeeded                           Defeated
                                                 | queue()  (anyone)
                                                 v
                                               Queued
                                                 | Timelock minDelay elapses, execute() (anyone)
                                                 v
                                              Executed
```

There is no `Expired` state in practice: the OZ `TimelockController` has no grace period, so a queued proposal stays executable indefinitely.

1. **Delegate.** Voting power is `getVotes`, which only counts delegated balances. A holder must call `delegate(self)` or `delegate(rep)`. The exception is a RepToken with a `defaultDelegate` configured (see below), which auto-delegates new holders.
2. **Propose.** `propose(targets, values, calldatas, description)`. The proposer needs `getVotes(proposer, now - 1) >= proposalThreshold`. Multiple actions in one proposal execute atomically.
3. **Voting delay.** The snapshot timepoint is `proposal time + votingDelay`. Delegations made during the delay still count.
4. **Vote.** `castVote`, `castVoteWithReason`, `castVoteWithReasonAndParams`, or `castVoteBySig`. Weight is the voter's votes at the snapshot. Delegation is one hop: a delegate cannot pass received votes on.
5. **Outcome.** Succeeded if `For > Against` (ties fail) and `For + Abstain >= quorum`, where `quorum = totalSupplyAtSnapshot * qvrm / 100`. A constitutional proposal needs `For * 10000 >= supermajorityBps * totalSupplyAtSnapshot` instead of `For > Against` (below).
   **Early decision.** A proposal is decided as soon as its outcome can't change. It is Succeeded before the deadline once For reaches `superQuorum = max(quorum, totalSupplyAtSnapshot / 2 + 1)` (OpenZeppelin `GovernorSuperQuorum`), and Defeated before the deadline once Against reaches half of `totalSupplyAtSnapshot`. Votes cast after that revert. With liquid delegation a few delegates can settle a proposal in one block, leaving only the Timelock delay.
6. **Queue.** Anyone calls `queue(targets, values, calldatas, keccak256(bytes(description)))`.
7. **Execute.** After the Timelock's `minDelay`, anyone calls `execute(...)` with the same arguments.

### Options mode (single-choice elections)

A proposal whose only action is an approved option source's election call (`IOptionSource`, for example an Autonet AnchorElection's `anchorWinner`) is an election among options the source registers while the proposal is Pending. The source says which call that is (`isElectionCall(data)`); any other call on a source, such as the election's `setParams`, is counted For/Against/Abstain like any proposal, so the REP that opposes it can vote Against (a source that can't answer runs no elections). Only the source may propose its election, and it needs no REP to: anyone else is refused (`GovernorRestrictedProposer`). The proposer is the only one who may cancel a Pending proposal, and an election's id is fixed by its call and description, so a member who could propose one could cancel it, or run it before its epoch, and kill that id for good. `castVote(id, i)` votes for option `i` (at most 256 options), one vote per account; the quorum counts every vote cast; the option with the most votes wins and a tie goes to the lowest `optionHash`. `proposalVotes` reports `(0, leading tally, 0)`, so early success needs one option alone at the super quorum, which no other option can then catch. Views: `optionVotes(id, i)`, `winningOption(id)` (decided once Succeeded, Queued or Executed), `optionSourceOf(id)`. Sources are approved by `setOptionSource(source, allowed)`: governance only, except that the factory that launched the DAO may call it until the Timelock makes the governor its proposer, so a module attached at launch can approve its source.

### Constitutional proposals (supermajority)

Some proposals change what makes the DAO's votes binding, how its votes run, who holds voting power, or the charter its Autonet agents are judged by. These are **protected**: they pass only if For holds `supermajorityBps` of all REP at the snapshot, `For * 10000 >= supermajorityBps * totalSupplyAtSnapshot` with at least one For vote, and the quorum is met as usual. REP that doesn't vote For counts against, whether it voted Against, abstained, stayed away or was never delegated. If too much REP is idle to reach the bar, the DAO can't make constitutional changes, including lowering the bar; its members can fork. Each DAO sets `supermajorityBps` at creation (`CoreParams.supermajorityBps`, 5001 to 10000, 0 for the default 6667); only a protected proposal can change it (`setSupermajority`, governance only).

Protection is decided once, in `propose`, from the proposal's targets and calldata, and fixed for that proposal (a later change of the threshold doesn't affect it). `proposalSupermajority(id)` returns its threshold in basis points, 0 for an ordinary proposal, and `propose` emits `ProposalSupermajority(proposalId, bps)` for each protected one. A proposal is protected if **any** of its actions:

| Action | Why |
|---|---|
| `editRegistry` or `batchEditRegistry` writing `jurisdiction.autonet.charter`, `jurisdiction.autonet.epoch_rules`, `jurisdiction.economy.rep_rate_bps`, `jurisdiction.autonet.rep_floor` (the least REP an Autonet epoch mints), `jurisdiction.autonet.epoch_target_value` and `jurisdiction.autonet.epoch_ceiling_votes` (the bounds of an epoch's length, which set how often the floor mints), any key under `jurisdiction.parity.` (what each token is worth, so the REP the Economy mints for it), or the Autonet contract addresses `jurisdiction.autonet.substrate`, `.rep_token`, `.tool_bond`, `.dao` and `.timelock`, on any target | The charter and epoch rules are the Autonet constitution, and the REP rate decides how much voting power economic activity mints. Every daemon reads the five addresses at start, so repointing one moves them all to another Substrate, ToolBond or governor; RepToken's delegate pool also reads the Substrate. The other `jurisdiction.autonet.*` addresses stay ordinary. Module attach and detach proposals write these keys in their own `batchEditRegistry` action (`ModuleProcessor`). Only the DAO's own Registry obeys its timelock, so matching any target costs nothing and needs no address |
| `upgradeToAndCall` or `upgradeTo` on any target | A proxy upgrade, such as the Substrate's (ERC-1967, upgradeable only by the DAO's Timelock), swaps the code under an address that balances, wallets and every daemon trust. Matched on any target like registry edits, so it needs no address |
| `setAnchorer` on any target | The Substrate's anchorer decides every epoch's mint root. Attaching Autonet makes the AnchorElection the anchorer; moving it to any other address hands that power over for good, as heavy as granting a minter |
| Any call to an approved option source other than its election call (`isElectionCall`) | The source's settings decide how its elections run: the AnchorElection's `setParams` decides who may put an epoch close on the ballot and how many. Like the governor's own settings, and whatever a source gains later |
| `editRegistry` or `batchEditRegistry` writing any key under `modules.`, on any target | The markers the processor attaches and detaches by: clearing one would strand an attached module's rights and let a second installation attach, and a bad one would block every detach |
| `setSpendCap` that raises an armed cap or sets 0 (removes a cap, even where none is armed yet), or `setWindowDuration` that shortens the window, on any target | The Registry's spend guard is meant to hold against a captured vote, so loosening it takes more than the vote it resists: otherwise one proposal could lift the cap and drain the treasury. Judged against the target when proposed (its `maxPerWindow(token)` and `windowDuration()`; a target that can't answer counts as loosening). Arming an unmetered token, lowering a cap and lengthening the window stay ordinary, so tightening is quick. An ordinary proposal can never set a cap above the one in force when it was proposed; one that arms a token proposed while it was unmetered could still replace a tighter cap set later |
| Any call to the DAO's Timelock | Its roles (`grantRole` would let a contract schedule calls without a vote), delay (the execution delay) and admin are what make votes binding |
| Any call to the governor itself | Only governance can call it, so every call is a change to how votes run: `setVotingDelay`, `setVotingPeriod`, `setProposalThreshold`, `updateQuorumNumerator` (the super quorum follows the quorum and the supply, and has no setter), `setSupermajority`, `setOptionSource` (which proposals run as elections), `updateTimelock`, and `relay`, which makes the governor, the Timelock's proposer, call anything |
| Any call to the governance token except `startPassiveEpoch`, `startDelegateEpoch` and `setDelegateBar` | Voting power: `mint`, `mintDelegated`, `burn`, `setMinter` and `setSlasher` (granting or revoking), `slash`, `reassign`, `setDefaultDelegate`, `setAutoDelegateExempt` and `setAdmin`, and whatever the token gains later. Reward epochs pay out treasury funds and stay ordinary |

Rights already granted keep working without a vote: a minter keeps minting, a slasher keeps slashing (the Economy's and Autonet's REP claims, ToolBond, the content court). What needs the supermajority is granting or revoking them, which is why **attaching or detaching any of today's modules is constitutional**: the Economy grants its REP claim minter rights, the content court gets slasher rights, and Autonet gets both plus an option source on the governor. Preparing an installation (`setup.prepareInstallation`) only deploys the module's own contracts; nothing on the DAO changes until the attach proposal executes, and every grant and Registry entry is in that proposal's calldata.

**Early decision** follows the same bar. For only grows, so a protected proposal passes before the deadline once For reaches the bar and the super quorum, and it is defeated once `(totalSupplyAtSnapshot - Against - Abstain) * 10000 < supermajorityBps * totalSupplyAtSnapshot`, when even every remaining vote For would fall short.

**Options mode never applies to a protected proposal**, even if its target is an approved option source: it is counted For/Against/Abstain under the supermajority.

### Timelock roles

`JurisdictionFactory` clones the Timelock and initializes it with empty proposer and executor lists and itself as temporary admin, then `finalize` sets:

| Role | Holder after deployment |
|---|---|
| `PROPOSER_ROLE` | The Governor only |
| `EXECUTOR_ROLE` | the governor alone. Anyone may call the governor's `execute`, which refuses a proposal that was ordinary when proposed but is protected now (`ProtectedSinceProposed`: a source approved or a spend cap armed since), so a proposal never runs under a weaker rule than the one in force when it runs |
| `CANCELLER_ROLE` | The governor (standard OZ wiring). The public `cancel` only works while a proposal is Pending, so no one can stop a queued operation; the timelock administers itself, so the DAO can grant this role to a guardian by proposal |
| `DEFAULT_ADMIN_ROLE` | The Timelock itself (OZ default); the factory's grant is revoked |

Consequences: role changes are possible, but only through a proposal executed by the Timelock. A queued operation cannot be cancelled by anyone, and the Governor's own `cancel` only works while a proposal is `Pending`.

### Parameters

`JurisdictionFactory.CoreParams` carries `votingDelay` and `votingPeriod` in **minutes** (the Governor converts), `proposalThreshold`, `quorumFraction` (percent of supply), `executionDelay`, the Timelock delay, in **seconds** (above `type(uint32).max`, `deployCore` reverts with `BadParams`), and `supermajorityBps` for constitutional proposals (0 for 6667).

## RepToken

`RepToken is ERC20Upgradeable, ERC20PermitUpgradeable, ERC20VotesUpgradeable, IAdminToken, IJurisdictionData`, 18 decimals, timestamp clock. Each DAO's token is a clone, initialized by `JurisdictionFactory` in the transaction that creates it.

### Authority

Two addresses matter, and they are set differently:

- `admin`: starts as the caller of `initialize` (`JurisdictionFactory`), then the Timelock from `finalize`. Module grants (`setMinter`, `setSlasher`) at origination run while the factory is still admin. `setAdmin` is admin-only and rejects `address(0)`.
- `timelockAddress`: set once in `initialize`; nothing can change it. Reward epoch functions (`startPassiveEpoch`, `startDelegateEpoch`, `setDelegateBar`) check this address, not `admin`.

| Function | Caller |
|---|---|
| `mint(to, amount)` | `admin` or an address in `minters` |
| `mintDelegated(to, amount)` | Same, and `to` votes for itself unless it already chose a delegate (used by `AutonetRepClaim`) |
| `burn(from, amount)` | `admin` only |
| `slash(from, amount)` / `reassign(to, amount)` | An address in `slashers`; `reassign` mints only out of what that slasher burned |
| `setMinter`, `setSlasher`, `setDefaultDelegate`, `setAutoDelegateExempt` | `admin` or `timelockAddress` |
| `startPassiveEpoch`, `startDelegateEpoch`, `setDelegateBar` | `timelockAddress` only |
| `setAdmin` | `admin` only |

### Transferability

REP is earned, so voting weight can't be bought: `transfer` and `transferFrom` always revert, and REP only moves by mint, burn and slash. `isTransferable()` always returns false, for readers that also follow older tokens.

### Minters

`minters[account]` lets a contract mint without being admin. It exists for modules and satellites such as `EconomyRepClaim` (mints REP for Economy earnings and spendings) and `AutonetRepClaim` (mints REP against Autonet earnings). Granting it is a governance action (a module attach proposal or a direct `setMinter`), except for modules attached at origination, whose grants the factory makes before handing the token to the Timelock. See [autonet.md](autonet.md).

### Slashers

`slashers[account]` lets a contract penalize REP without being admin (used by `ToolBond`). `slash(from, amount)` burns up to the holder's balance and adds what it burned to `slashedCredit[slasher]`; `reassign(to, amount)` mints out of that credit only, and `to` votes for itself unless it already chose a delegate. So a slasher moves existing REP and can never create it. `getPastBalance(account, timepoint)` exposes the balance snapshots verdicts weigh flags by. Granting it is a governance action, and a powerful one: a slasher can cut any holder's voting power.

### Default delegate

If `defaultDelegate != address(0)`, any account that receives tokens (mint or transfer) while it has no delegate is auto-delegated to `defaultDelegate` and `AutoDelegated` is emitted. It never fires for the default delegate itself, for accounts in `autoDelegateExempt` (inventory-holding contracts, so unsold float does not vote), or for accounts that already chose a delegate. A holder can always re-delegate; their choice is never overwritten. Disabled by default.

### Reputation from the Economy

RepToken knows nothing about any Economy. In a DAO with the `economy` [module](modules.md), `EconomyRepClaim.claim()` reads the caller's cumulative earnings and spendings per token from `Economy.getUser`, takes the increase since the last claim (watermarks `claimedEarnings` / `claimedSpendings` on the claim contract), and mints through `RepToken.mint` as a minter:

```
reputation = unclaimedAmount * parity / 1e18
parity     = Registry["jurisdiction.parity.<lowercase token hex address>"]
```

Parity is an 18-decimal fixed-point multiplier (`1e18` = 1:1, and a 6-decimal token at 1:1 uses `1e30`). A missing or zero parity mints nothing for that token, but the claimed watermark still advances. See [registry-settings.md](registry-settings.md) and [economy.md](economy.md).

### Reward epochs

There are two pools, each with its own budget, and starting either one is an ordinary proposal. The passive pool pays every holder by REP balance. The delegate pool pays delegates by the voting weight others gave them, above a bar. Delegating has no effect on the passive pool.

```solidity
uint16 public delegateBarBps;                                                // 100 (1% of all REP) from initialize

function setDelegateBar(uint16 newBarBps) external;                          // timelock only, <= 10000
function startPassiveEpoch(uint256 budget, address paymentToken) external;   // timelock only
function startDelegateEpoch(uint256 budget, address paymentToken) external;  // timelock only
function receivedWeight(address account, uint256 timepoint) public view returns (uint256);
function rewardOf(uint256 epochId, address account) public view returns (uint256);
function claimReward(uint256 epochId) external;
function pastDelegatee(address account, uint256 timepoint) public view returns (address);
function rewardPurpose(uint256 epochId, address paymentToken) public pure returns (bytes32);
    // keccak256(abi.encodePacked("REWARD", epochId, paymentToken))
```

**Starting.** Both start functions increment `currentRewardEpoch` (the pools share the numbering), record `{budget, paymentToken, startTimestamp, pool, delegateBarBps}`, and call `Registry.earmarkFunds(rewardPurpose(...), budget, paymentToken)` in the same transaction. There is no separate earmark step; the call reverts if the Registry's unreserved balance of that token is below `budget`. `paymentToken` may be `Registry.NATIVE_TOKEN` (`0xEeee...EEeE`) for the native currency. A delegate pool keeps the bar in force when it starts; `setDelegateBar` only affects later epochs.

**Computing.** All inputs are read at `snapshot = startTimestamp - 1`, with `total = getPastTotalSupply(snapshot)`:

```
passive:   reward = pastBalance(account) * budget / total

delegate:  received = getPastVotes(account, snapshot) - (pastDelegatee(account, snapshot) == account ? pastBalance : 0)
           received -= (owner = Substrate.getAgentOwner(account)) != 0 && pastDelegatee(owner, snapshot) == account ? pastBalance(owner) : 0
           reward   = received * 10000 >= delegateBarBps * total ? received * budget / total : 0
```

A delegate's own REP counts for neither the bar nor the pay, and a delegate needs no REP of its own. With Autonet installed (`jurisdiction.autonet.substrate` in the Registry), an operator's owner's REP delegated to it is the household's own and doesn't count either. The binding read is the current one, not one at the snapshot, and the pay still goes to whoever claims, the operator. Without Autonet, or for an account with no owner bound, nothing changes. The delegate budget is a ceiling, not a full payout: it would all be paid only if every REP were delegated to delegates above the bar. What isn't earned comes back through the reclaim below.

Nothing on chain stops a member from delegating to their own second wallet and earning from both pools; that is left to each jurisdiction's code of conduct, enforced by burning REP through a constitutional proposal.

`pastDelegatee` is backed by a per-account delegatee checkpoint trace written on every `_delegate` (including auto-delegation); balances use a separate `_balanceHistory` trace written in `_update`.

**Claiming.** `claimReward(epochId)` marks `hasClaimedReward[epochId][caller]`, then calls `Registry.disburseEarmarked`, which pays ERC20 or native currency. Zero rewards revert.

**Unclaimed funds.** Each epoch's claim window is fixed when the epoch starts: `benefits.claim.gracePeriod` at that moment, kept between 30 days (`Registry.MIN_REWARD_GRACE`, so no later vote can cut it short) and 365 days (`MAX_REWARD_GRACE`, so a huge value can't reserve the unclaimed budget for good). After the next epoch has started and that window has passed since that start, the Timelock can call `Registry.reclaimEarmarkedFunds(epochId, paymentToken)` to release the remaining reservation back to the free treasury balance. The money never leaves the Registry; only the earmark is lifted.

`getRewardEpochStart(epochId)` is the only `IJurisdictionData` function and is what the Registry uses for that grace-period check.

## Registry

One contract per jurisdiction. `owner` is the Timelock after deployment.

### Access

| Modifier / check | Allowed callers | Functions |
|---|---|---|
| `_treasuryOps` | `owner` | `transferETH`, `transferERC20`, `transferERC721`, `setSpendCap`, `setWindowDuration`, `withdrawEarmarkedFunds`, `reclaimEarmarkedFunds` |
| `_regedit` | `owner` or `wrapper` | `editRegistry`, `batchEditRegistry`, `setJurisdictionAddress` |
| owner or `jurisdictionAddress` | | `earmarkFunds` |
| `jurisdictionAddress` only | | `disburseEarmarked` |
| `owner`, once | | `transferOwnership`: the factory's handover to the Timelock at creation; afterwards it always reverts (`ownershipHandedOver`), so no vote can take the Registry out of the DAO |

`wrapper` is fixed at creation (`initialize`; a constructor argument in older DAOs): `address(0)` for DAOs from `JurisdictionFactory` (DAOs from the old standard factories have the factory). `jurisdictionAddress` is the governance token, set once by the factory at creation: it earmarks and pays out reward epochs, which no proposal can take back, so no vote can repoint it (`setJurisdictionAddress` reverts once it is set).

### Configuration store

`editRegistry(key, value)` (emits `RegistryUpdated`), `batchEditRegistry(keys, values)` (emits `RegistryUpdated` per key; arrays must match in length), `getRegistryValue`, `getAllKeys`, `getAllValues`. Values are strings; consumers parse them. Keys in use are listed in [registry-settings.md](registry-settings.md).

### Earmarks

Earmarks reserve real balance, per token:

- `earmarkedFunds[purpose]`, `earmarkToken[purpose]` (a purpose is bound to one token forever), `totalEarmarked[token]`.
- `earmarkFunds` requires `balance(token) >= totalEarmarked[token] + amount`, so the same funds cannot be promised twice.
- `transferETH` and `transferERC20` require `balance >= totalEarmarked[token] + amount`, so ordinary spending cannot touch reserved funds.
- `withdrawEarmarkedFunds(purpose, amount)` (owner) releases a reservation without moving funds. It refuses purposes the jurisdiction earmarked (reward epochs, tracked in `rewardEarmark`); those only come back through `reclaimEarmarkedFunds` after the grace period, so members always get their full claim window.
- `disburseEarmarked` pays from a reservation (ERC20 `transfer` or native `call`) and is `nonReentrant`.

### Spend cap

A per-token fixed-window rate limit on outflows: `maxPerWindow[token]` (0 = unmetered, the default), `windowDuration` (default 7 days), `windowStart`, `spentInWindow`, `remainingInWindow(token)`. It meters `transferETH`, `transferERC20` and `disburseEarmarked` against the same per-token window; ERC721 transfers are not metered. Being fixed-window, up to 2x the cap can leave across a window boundary, so size the cap at half the tolerable burst.

## Debates

Debates are a jurisdiction's non-executive consensus tool, and there is no debates contract. A debate is opened by an ordinary proposal whose action writes `debates.<id>` = `open` to the DAO's registry, with the title and thesis in the proposal's description, and retired by a proposal that clears the entry. Arguments and stakes are EIP-712 messages signed by members (no gas), checked by the werule indexer against the chain (signature, voting power at least the proposal threshold, a budget of 100% of the author's voting power per debate) and published with the DAO's data. Scores are floored at zero, so a refuted argument stops counting without pushing its parent the other way. Specification: [DEBATES.md](https://github.com/EightRice/werule-indexer/blob/master/DEBATES.md).

## Common proposals

All are `dao.propose([target], [0], [calldata], description)`.

| Action | Target | Calldata |
|---|---|---|
| Pay from treasury | Registry | `transferERC20(token, to, amount)` or `transferETH(to, amount)` |
| Mint / burn REP | RepToken | `mint(to, amount)` / `burn(from, amount)` |
| Set a token's parity (constitutional) | Registry | `editRegistry("jurisdiction.parity.0x...", "1000000000000000000")` |
| Start a passive pool | RepToken | `startPassiveEpoch(budget, token)` |
| Start a delegate pool | RepToken | `startDelegateEpoch(budget, token)` |
| Change the delegate bar | RepToken | `setDelegateBar(bps)` |
| Arm the spend cap | Registry | `setSpendCap(token, cap)` |
| Grant a minter | RepToken | `setMinter(contract, true)` |
| Grant a slasher | RepToken | `setSlasher(contract, true)` |
| Attach or detach a module | as built | `ModuleProcessor.installCalls(setup, id)` / `uninstallCalls(setup, id)` (see [modules.md](modules.md)) |
| Economy parameter | Economy | `setPlatformFee(bps)` etc. (see [economy.md](economy.md)) |
| Overrule arbitration | Project | `daoOverrule(percent, rulingHash)` (inside the appeal window, or on a silent arbiter) |
| Veto a project | Project | `daoVeto()` |

An appeal is this proposal, registered with `registerDaoProposal` (the indexer does this on projects when the proposal is created; anyone can). ToolBond has no appeal window: the DAO clears or designates a tool's malware verdict by ordinary proposal at any time ([autonet.md](autonet.md)). `appealPeriod` is set by the DAO, fixed when the window opens and has no floor. An overrule registered inside it holds finalization and lands even if its vote ends after the window. The contract keeps one timestamp, the latest moment a registered proposal could land (its vote deadline, a day to queue, the timelock delay and a day to execute, or its eta and a day once queued), so any number of filings costs nothing to check; once anyone appeals, finalization waits that full time even if the appeal fails early. On a project, a veto registered during cooling-off holds signing the same way, and a proposal registered before `arbitrationDeadline` holds the arbitration timeout. See [economy.md](economy.md#dao-proposal-holds) and [autonet.md](autonet.md). The ContentCourt still floors its appeal window at a full proposal lifecycle plus two days, and nothing is registered there.

## Known caveats

- **Minters and slashers act without a vote.** Once granted (by a constitutional proposal, or at creation), a minter or slasher changes voting power on its own terms: a REP claim mints for activity, ToolBond slashes. Granting is where the DAO decides how far it trusts each one.

- **Old standard DAOs cannot run reward epochs.** Early builds of the removed `StandardFactory*` contracts passed `address(this)` (the factory) as the RepToken's `timelockAddress`. Because it is immutable, `startPassiveEpoch`, `startDelegateEpoch` and `setDelegateBar` are permanently uncallable on those DAOs. Admin-gated functions still work because `admin` is moved to the real Timelock. `JurisdictionFactory` passes the real Timelock.
- **Reward-epoch events are not indexed.** The indexer does not listen to `NewRewardEpoch` or `RewardClaimed`; apps must read them from chain.

## Further reading

- [architecture.md](architecture.md): contract graph, deployment flow, indexer and apps
- [economy.md](economy.md): projects, arbitration, appeals
- [registry-settings.md](registry-settings.md): registry keys and Economy parameters
- [technical-reference.md](technical-reference.md): full API
- [autonet.md](autonet.md): Autonet satellites (minters)
- [deployments.md](deployments.md): live addresses
- [OpenZeppelin Governor 5.x](https://docs.openzeppelin.com/contracts/5.x/governance)
