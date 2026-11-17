# Architecture

How the contracts fit together, how a jurisdiction is deployed, and how off-chain components (indexer, Firestore, the two web apps) consume it. Governance mechanics are in [governance.md](governance.md); the marketplace is in [economy.md](economy.md); API detail is in [technical-reference.md](technical-reference.md); live addresses are in [deployments.md](deployments.md).

## System overview

A **jurisdiction** is a set of contracts sharing one Timelock as its on-chain identity:

- **Core** (every DAO): Governor, Timelock, Registry (treasury + config), and a non-transferable RepToken.
- **Modules** (optional, see [modules.md](modules.md)): the `economy` module (an `Economy` that clones escrow projects, plus an `EconomyRepClaim` that mints REP for what members earn and spend in it), `content_court` and `autonet`. Attached at origination or later by proposal. A DAO has an Economy when its Registry has `jurisdiction.economy`.
- **Satellites** (optional): standalone contracts that plug into the RepToken, Registry and Timelock, such as `AutonetVault`. See [autonet.md](autonet.md).

## Contract graph

```
                         +-----------------------+
                         |  HomebaseDAO          |  OZ Governor (votes from RepToken)
                         |  (Governor)           |
                         +-----------+-----------+
                                     | PROPOSER, CANCELLER
                                     v
+-----------------+  admin   +-------+---------------+  owner   +-------------------+
|  RepToken       |<---------+  TimelockController   +--------->|  Registry         |
|  ERC20Votes,    |          |  executes everything; |          |  treasury, config,|
|  reward epochs, |          |  anyone may execute   |          |  earmarks, cap    |
|  minters        |          +---+-------------+-----+          +---------+---------+
+--+-----+----+---+              |             |                          ^
   |     |    |   jurisdiction   |             | onlyGovernance           | fees, sweeps,
   |     |    +------------------|-------------|--------------------------+ earmarks /
   |     |      earmark/disburse |             v                            disbursements
   |     |                       |   +---------+-----------+   getUser()   +----------------+
   |     |                       |   |  Economy            +-------------->| EconomyRepClaim|
   |     |                       |   |  (economy module)   |               | (minter)       |
   |     |                       |   |  clones projects,   |               +-------+--------+
   |     |                       |   |  user profiles      |                       |
   |     |                       |   +----+-----------+----+                       |
   |     |                       |        | Clones    | Clones                     |
   |     |                       |        v           v                            |
   |     |                       |   NativeProject  ERC20Project                   |
   |     |                       +-->  daoVeto / daoOverrule gated to the Timelock |
   |     +<----------------------------------------------------------------- mint -+
   |
   |  minters / slashers / readers
   v
Modules: EconomyRepClaim, AutonetRepClaim, ToolBond, ContentCourt
```

### Who controls what

| Contract | Control after deployment |
|---|---|
| Governor | Self-governed: settings changes are proposals executed via the Timelock |
| Timelock | Governor holds `PROPOSER_ROLE` and `CANCELLER_ROLE`; `EXECUTOR_ROLE` is the Governor alone (anyone may call the Governor's `execute`, which checks the proposal is still allowed to run); its own admin (see [governance.md](governance.md) for what cancelling can reach) |
| Registry | `owner` = Timelock (treasury ops, earmark release, registry edits). `jurisdictionAddress` = the token (earmark, disburse). No `wrapper` |
| RepToken | `admin` = Timelock (mint, burn, setters); `timelockAddress` (the real Timelock, set once at initialization) gates reward epochs; `minters` mint, `slashers` slash |
| Economy | `onlyGovernance`: `admin` until DAO addresses are set, then the Timelock forever |
| Projects | Parties act directly; the Timelock can `daoVeto` and `daoOverrule` (in `Appealable`, or a silent `Dispute`); anyone can `registerDaoProposal` to hold the project for a live one |

### Economy and project clones

`Economy` holds `nativeProjectImplementation` and `erc20ProjectImplementation`. `createProject` / `createERC20Project` require the caller to hold at least `projectThreshold` REP, then `Clones.clone` the implementation (EIP-1167), initialize it with the Timelock and Governor addresses, and mark it in `isProjectContract`. Only marked projects can call `updateEarnings`, `updateSpendings`, `registerBacker` and `registerProjectRoles`, which build the per-user profile that `EconomyRepClaim.claim` reads. Platform fees go straight to the Registry.

`setImplementations` is set by the module's setup before the handover and fixed after it: project clones report earnings, which mint REP, so their code can't change by vote. A new implementation comes with a new module version (detach and attach, both constitutional).

**Admin hand-off.** `Economy.initialize` sets `admin = msg.sender`, here `EconomySetup`, which clones the Economy and initializes it in the same transaction. While `timelockAddress == 0`, `onlyGovernance` means `admin`; `EconomySetup.prepareInstallation` configures the Economy and calls `setDaoAddresses` (admin only, once) in the same transaction, after which `onlyGovernance` means the Timelock and `transferAdmin` is disabled. A prepared but unattached Economy is already Timelock-governed; attaching only grants its `EconomyRepClaim` minter rights and records the Registry keys.

**DAO proposal holds.** Projects don't floor their windows at a proposal lifecycle. Instead a live proposal that calls `daoVeto` or `daoOverrule` on a project, registered there with `registerDaoProposal` inside a window (by the indexer on `ProposalCreated`, or by anyone), blocks signing, the arbitration timeout or finalization until it could last land ([economy.md](economy.md#dao-proposal-holds)). Cooling-off is never below the Economy's `minCoolingOffPeriod`, fixed by `EconomySetup` before the hand-over.

### Modules and satellites

Modules are prepared by a `ModuleSetup` and attached by `JurisdictionFactory.finalize` or by a proposal built by `ModuleProcessor`; attaching executes the setup's RepToken grants and records its Registry keys. See [modules.md](modules.md).

| Contract | Comes from | Relationship to the jurisdiction |
|---|---|---|
| `Economy`, `EconomyRepClaim` | `economy` module (`EconomySetup`) | Marketplace governed by the Timelock; the claim is a RepToken minter |
| `ContentCourt` | `content_court` module | RepToken slasher. See [content-court.md](content-court.md) |
| `AutonetVault`, `AutonetRepClaim`, `ToolBond`, ... | `autonet` module (`AutonetSetup`) | Vault mints ATN on the Autonet `Substrate`, payment to the Registry; the REP claim is a minter against ratified ATN earnings; ToolBond is a slasher |

`Substrate` and the ATN token come from the separate Autonet repo. Details in [autonet.md](autonet.md).

### Debates

Debates are a jurisdiction's non-executive consensus tool, and there is no debates contract. A debate is opened by an ordinary proposal whose action writes `debates.<id>` = `open` to the DAO's registry, with the title and thesis in the proposal's description, and retired by a proposal that clears the entry. Arguments and stakes are EIP-712 messages signed by members (no gas), checked by the werule indexer against the chain (signature, voting power at least the proposal threshold, a budget of 100% of the author's voting power per debate) and published with the DAO's data. Scores are floored at zero, so a refuted argument stops counting without pushing its parent the other way. Specification: [DEBATES.md](https://github.com/EightRice/werule-indexer/blob/master/DEBATES.md).

## Deployment

### Implementations and clones

Every DAO's core is four EIP-1167 clones. The suite deploys one implementation of each contract, `JurisdictionTimelock` (OpenZeppelin's `TimelockControllerUpgradeable`), `Registry`, `RepToken` and `HomebaseDAO`, and `JurisdictionFactory` holds their addresses (`timelockImplementation`, `registryImplementation`, `tokenImplementation`, `governorImplementation`). `deployCore` clones each one and calls its `initialize` in the same transaction, so no one can initialize a DAO's contract before the factory does. Each implementation's constructor calls `_disableInitializers()`, so the implementations themselves can never be initialized.

Module setups work the same way with implementations fixed when the setup is deployed: `EconomySetup` clones `Economy` and `EconomyRepClaim`, `ContentCourtSetup` clones `ContentCourt`, and `AutonetSetup` clones `ToolBond`, `AutonetVault`, `AutonetRepClaim`, `AnchorElection`, `ServiceRegistry` and `PaymentChannel`, and makes the Substrate an ERC-1967 proxy that only the jurisdiction's Timelock can upgrade (see [autonet.md](autonet.md#genesis-autonetsetup)). Each clone is initialized in the transaction that creates it.

The clones are not upgradeable proxies: an EIP-1167 clone delegates to one fixed implementation forever, with no admin and no upgrade path. The contracts build on `@openzeppelin/contracts-upgradeable` only because a clone runs no constructor, so their setup lives in initializers and storage.

Cloning replaces deploying four full contracts per DAO. Measured on a local Hardhat chain at Ethereum mainnet's current (pre-Glamsterdam) gas pricing, `deployCore` costs about 1.35M gas (11.3M with the former sub-factories) and a jurisdiction with all three modules about 7.2M (33.4M with every contract deployed whole). On Sepolia, which already prices state creation under EIP-8037, the old core alone used about 82M.

### JurisdictionFactory

One factory creates every DAO (Firestore `jurisdictionFactory`). `CoreParams` holds `name`, `symbol`, `description`, `initialMembers`, `initialAmounts`, `votingDelay` and `votingPeriod` (minutes), `proposalThreshold`, `quorumFraction` (percent), `executionDelay` (seconds, at most `type(uint32).max`) and `supermajorityBps` (0 for `DEFAULT_SUPERMAJORITY_BPS`, 6667).

```
deployCore(params)                                  (tx 1, by the originator)
  require matching member and amount lengths, executionDelay <= type(uint32).max   (BadParams)
  timelock = clone(timelockImplementation).initialize(executionDelay, [], [], admin = this)
  registry = clone(registryImplementation).initialize(owner = this, wrapper = 0)
  token    = clone(tokenImplementation).initialize(..., registry, timelockAddress = timelock, ...)   (admin = this)
  governor = clone(governorImplementation).initialize(token, timelock, name, settings, launcher = this, supermajority)
  registry.setJurisdictionAddress(token)
  record the pending core under the registry, bound to msg.sender
  emit CoreDeployed

setup.prepareInstallation(core, data)               (per module, by anyone; see modules.md)

finalize(core, modules, keys, values)               (last tx, originator only)
  require pending, caller == originator, core matches  (NotPending, NotOriginator, WrongCore)
  registry.batchEditRegistry(keys, values)
  for each module, in order:
    ModuleProcessor.checkInstall(setup, id, registry)
    execute its install actions against this token or Registry only  (ForeignTarget, ActionFailed)
    registry.batchEditRegistry(module entries)
    emit ModuleAttached
  token.setAdmin(timelock); registry.transferOwnership(timelock)
  timelock: PROPOSER, CANCELLER and EXECUTOR to the Governor, revoke factory admin
  emit NewDaoCreated; delete the pending core
```

`deploy(params, keys, values)` runs `deployCore` and `finalize` with no modules in one transaction. An economy DAO is `deployCore`, `EconomySetup.prepareInstallation`, then `finalize` with that installation (`scripts/deploy-autonet-jurisdiction.js` adds the Autonet module after it).

Binding the pending core to its originator stops anyone else from finalizing a half-built DAO with their own modules or keys. `test/factory-deployment.test.js` and `test/modules.test.js` cover it.

## Off-chain: indexer, Firestore, apps

```
     Etherlink (Shadownet today)
   factories  Governors  RepTokens  Registries  Economies  Projects
        \         |          |          |           |         /
         +--------+----------+----------+-----------+--------+
                                 | events (RPC polling)
                                 v
                  +----------------------------------+
                  |  Python indexer (EC2,            |
                  |  one service per network)        |
                  |  apps: homebase, trustless, ...  |
                  +---------+--------------+---------+
                            |              |
             Firestore homebase-6907d    Firestore trustless-58262
             contracts/<network>         contracts/<network>
             idaos<network>/<dao>/...    <network>/<economy>/projects/<project>
                            |              |
                            v              v
                       werule.io      trustless.business
                       (DAOs, votes,  (economies, projects,
                        treasury)      disputes)
                            \              /
                             +-- wallets --+--> transactions go straight to the contracts
```

- **Indexer** (`../indexer`, deployed on EC2 as `indexer@<network>`). The `homebase` app watches `jurisdictionFactory` from `contracts/<network>` for `NewDaoCreated`, then follows each new Governor, token and Registry (proposals, votes, delegation, transfers, `RegistryUpdated`). A DAO with a `jurisdiction.economy` Registry key is an economy DAO, and its Economy document goes into the trustless project. (The indexer is being ported from the old per-kind factory fields to this; the live Shadownet suite still predates it, see [deployments.md](deployments.md).) The `trustless` app then follows each Economy (`NewProject`) and every project clone (funding, signing, disputes, arbitration, appeals, payouts). It checkpoints `lastSyncedBlock` in `contracts/<network>`. Other apps (`afterme`, `autonet`) are out of scope here.
- **Firestore**. Two Firebase projects, one per web app. `contracts/<network>` is the per-network config both the indexer and the apps read (RPC, factory and implementation addresses). Shadownet uses `contracts/Etherlink-Shadownet`, `idaosEtherlink-Shadownet` and `Etherlink-Shadownet/<economy>/projects`. Schema: [firestore-schema.md](firestore-schema.md).
- **Apps**. werule.io is the DAO app (create DAOs, propose, vote, delegate, treasury). trustless.business is the economy app (create economies, projects, fund, sign, dispute, appeal). Both read indexed state from Firestore and send transactions from the user's wallet directly to the contracts.

## Where state lives

| State | Location | Source of truth |
|---|---|---|
| Votes, delegation, balances, delegatee history | RepToken checkpoints | Chain |
| Proposals and vote tallies | Governor | Chain |
| Queued operations | Timelock | Chain |
| Treasury balances, earmarks, spend-cap windows | Registry | Chain |
| Jurisdiction config (parities, grace period, descriptions) | Registry key/value store | Chain ([registry-settings.md](registry-settings.md)) |
| Reward epochs and claims | RepToken | Chain (not indexed) |
| Attached modules | Registry `modules.<name>` = `"<setup>:<id>"` | Chain ([modules.md](modules.md)) |
| Economy REP claim watermarks | `EconomyRepClaim` | Chain |
| Economy parameters, user earnings/spendings, project list | Economy | Chain |
| Escrow balances, stage, parties, terms, disputes and deposits | Each project clone | Chain |
| Factory and implementation addresses per network | Firestore `contracts/<network>` (both projects) | Firestore, mirrored in [deployments.md](deployments.md) |
| DAO, proposal, member and project views | Firestore collections | Derived by the indexer; rebuildable from chain |

Nothing in Firestore is authoritative for chain state: wiping a collection and replaying the indexer from the factory deployment block rebuilds it.

## Upgradeability

Nothing is upgradeable in place. The core and module contracts are clones of fixed implementations, not upgradeable proxies ([Implementations and clones](#implementations-and-clones)), so a new implementation reaches only DAOs or installations created after a new factory or setup version points at it. Factories are replaced by deploying new ones and updating `contracts/<network>`; existing DAOs are untouched. New module versions are published in `ModuleCatalog` and affect only installations prepared afterwards. The Economy's project implementations can be swapped by governance (`setImplementations`), affecting only new projects. Registry contents and Governor settings change through proposals.
