# Deployments

Addresses, build commands, deploy scripts and the local end-to-end harnesses. API details are in [technical-reference.md](technical-reference.md); the Autonet genesis flow is in [autonet.md](autonet.md).

## Deployed addresses

### Mainnets: Ethereum (1), Polygon (137), Etherlink (42793)

Deployed 2026-11-22 by `scripts/deploy-jurisdiction-suite.js` (networks `mainnet`, `polygon`, `etherlink`), **core only**: the catalog is empty, and the curator publishes modules in it later ([modules.md](modules.md)). The deployer was a new key that sent the same seven transactions on each chain, so the addresses are the same on all three. Arbitrum One (network `arbitrum`) is prepared and not deployed yet.

| Contract | Field | Address |
|----------|-------|---------|
| JurisdictionFactory | `jurisdictionFactory` | `0xAF47F40E996a81b6F818BD6fA354CF60e082b05A` |
| ModuleCatalog | `moduleCatalog` | `0x1FF61027a41453051A23b1Ec92f57a7BBAa9b7aF` |
| ModuleProcessor | `moduleProcessor` | `0x606e6B5BD4E0d41640D9eE2331A454D4fCda3CaB` |
| JurisdictionTimelock implementation | `timelockImplementation` | `0xe8a1bD16E7Fb707B172A5110c1E8C96D959550c7` |
| Registry implementation | `registryImplementation` | `0xa20d87717e602B2F82e34D4158c4E8f76385EFD5` |
| RepToken implementation | `tokenImplementation` | `0xB93Fa44eEb4F54447Ca9d6613190f9bA5E9fcbAA` |
| HomebaseDAO implementation | `governorImplementation` | `0x807c40A5896FE426E3e1a7C45c404D8476035723` |

The deployer, `0x81926df0Cf2692764E4CbC02ef5e642897a930e1`, owns the catalog: it is the curator, the only address that can publish a module there. Indexing starts at block 26472905 (Ethereum), 97781306 (Polygon) and 58662710 (Etherlink). The network files are `deployments/networks/<Ethereum|Polygon|Etherlink>.json`, published to R2 for the werule indexer.

### Testnets: Sepolia (11155111) and Etherlink Shadownet (127823)

Both carry the full suite as of 2026-11-22, from the same code as the mainnet core, and both are indexed by the werule indexer and listed in werule (labelled as testnets).

| Network | JurisdictionFactory | Modules in the catalog | Indexed from block |
|---------|---------------------|------------------------|--------------------|
| Sepolia | `0xC5D1667B2F05BCa586EDD76c9217d4720c4c7dd0` | economy, autonet | 12162359 |
| Etherlink Shadownet | `0xAE13374CABcD99B1e7DCB9bC878ceA09Bb7c4419` | economy, content_court, autonet | 7509736 |

Autonet 1.2 (2026-11-26, no ATN: services and tool bonds in the value index's tokens, the REP floor) is the catalog's latest build on both, and werule installs the latest: setup `0x6dE3C6bFf54D08dcB7cFf9490989b147c506ffDA` on Sepolia, `0xAF71487A4cEF910fD027c47082088877b3681Ad6` on Shadownet. Jurisdictions that installed 1.1 keep its contracts.

The other addresses are in `deployments/<sepolia|etherlink-shadownet>-jurisdiction.json` and in the network files. Base Sepolia (84532) holds a suite at the Shadownet addresses that nothing uses: its network file is not published and werule does not list it. The section below describes the earlier Shadownet suite and is kept for reference.

### Etherlink Shadownet (chainId 127823)

> **Pre-modules suite, pending redeploy.** The live Shadownet contracts below are the suite deployed 2026-10-13, before the [module](modules.md) refactor: per-kind factories (StandardFactory family, TrustlessFactory with EconomyFactory) that no longer exist in this repo. A redeploy with `scripts/deploy-jurisdiction-suite.js` replaces them with JurisdictionFactory, ModuleCatalog, ModuleProcessor and the module setups, under the new Firestore fields listed below.

Deployed 2026-10-13. **The source of truth is Firestore `contracts/Etherlink-Shadownet`** (in both `homebase-6907d` and `trustless-58262`); the web apps and the indexer read factory and implementation addresses from there. The old Ghostnet testnet (chainId 128123) is retired.

| Contract | Firestore field | Address |
|----------|-----------------|---------|
| StandardFactory | `wrapper` | `0x60E813F889c4c29eB4FB8614fa37fFA7587e305B` |
| StandardFactoryTransferable | `wrapper_t` | `0xAffB86fD7C552c1313C5ACF17fCCA38f3846319A` |
| StandardFactoryWrapped | `wrapper_w` | `0xd8dfad1Aae03BF9b193eE362e7764CEa2c7A0f1B` |
| TrustlessFactory | `wrapper_trustless` | `0xd3aDda8626C18ec4E85985cc6B489d96D836C07f` |
| NativeProject implementation | `nativeProjectImpl` | `0x97969B2dE8C60A94Dc2Ee6019aD7E3C5Ef119E4B` |
| ERC20Project implementation | `erc20ProjectImpl` | `0x0f607F4dFD86EA3FA0155576b1d22EaA8A72A0Fa` |
| InfrastructureFactory | | `0xC32Dd770Aad25d3693fA8C36f7E6D9Fc9874F667` |
| DAOFactory | | `0xE6c4A9c8cb7a5872Ac9Bdd2b6916b75576Dd263F` |
| RepTokenFactory | | `0x42998c90EE035F3FB89C222b519C4553bE886ed7` |
| EconomyFactory | | `0x5675e32c042eeeF863F7B06FB3cEbb48D1175FDb` |
| WrappedRepTokenFactory | | `0x4d14Fd053337D467C625057780d1b258F84FF4Aa` |

Everything was deployed together by the since-removed full-suite script (output in `deployments/etherlink-shadownet-full-suite.json`). Economies created through the web app take implementation addresses from Firestore, so project-only changes do not need a factory redeploy (on the pre-modules suite).

After the redeploy, `contracts/<network>` holds these fields (written to `deployments/<etherlink-shadownet|localhost>-jurisdiction.json` by `scripts/deploy-jurisdiction-suite.js`); `wrapper`, `wrapper_t`, `wrapper_w`, `wrapper_trustless` and `autonetGenesis` go away:

| Field | Contract |
|-------|----------|
| `jurisdictionFactory` | JurisdictionFactory (the indexer watches its `NewDaoCreated`) |
| `moduleCatalog` | ModuleCatalog (modules, versions, metadata; werule lists modules from it) |
| `moduleProcessor` | ModuleProcessor (builds attach and detach proposals) |
| `nativeProject`, `erc20Project` | Project implementations (EconomySetup also holds them as immutables) |

The JSON file also records each module's setup, repo and version, and the four core implementations every DAO is cloned from (`timelockImplementation`, `registryImplementation`, `tokenImplementation`, `governorImplementation`). Suites deployed before the core became clones record the three sub-factories (`infrastructureFactory`, `daoFactory`, `repTokenFactory`) instead; the next deploy of the suite replaces them with the four implementations.

Autonet contracts (Substrate, REP claim, ToolBond and the rest) are recorded in each jurisdiction's own Registry under `jurisdiction.autonet.*`. Jurisdictions launched before 2026-11-27 also have `jurisdiction.autonet.vault`, from the ATN era. Read them from there rather than from `deployments/autonet-jurisdiction-ets.json`, which records an earlier (2026-07-08) attachment with different addresses.

### Networks (`hardhat.config.js`)

| Name | Chain ID | RPC | Status |
|------|----------|-----|--------|
| `ets` | 127823 | `https://node.shadownet.etherlink.com` | **Current testnet** |
| `mainnet` | 1 | Infura | Ethereum mainnet, core suite |
| `polygon` | 137 | Infura | Polygon mainnet, core suite |
| `arbitrum` | 42161 | Infura | Arbitrum One, prepared |
| `etherlink` | 42793 | `https://node.mainnet.etherlink.com` | Etherlink mainnet, core suite |
| `etm` | 42793 | `https://node.mainnet.etherlink.com` | Etherlink mainnet on the older key |
| `et` | 128123 | `https://node.ghostnet.etherlink.com` | Retired (Ghostnet) |
| `baseSepolia` | 84532 | `https://sepolia.base.org` | Not in use |
| `sepolia` | 11155111 | Infura | |
| `localhost` / `hardhat` | 31337 | `http://127.0.0.1:8545` | Local |
| `ganache` | 1337 | `http://127.0.0.1:7545` | Local |

**Explorer verification.** `deploy-jurisdiction-suite.js` verifies every contract it deploys right after deploying (`scripts/lib/verify.js`): on Etherscan through its V2 API for Ethereum and Base (one key, `ETHERSCAN_API_KEY` in `config.js`), on Blockscout for those and Etherlink, and on Sourcify, none of which need a key. Autonet's implementations are submitted from the compiler input and metadata `scripts/sync-autonet-artifacts.js` copies to `test/fixtures/autonet/build`. A DAO's contracts need nothing: explorers recognize its clones (EIP-1167) and its Substrate's proxy (ERC-1967) and show the implementation's verified source. Failures are reported, not fatal (`VERIFY=0` skips the step); `npx hardhat run scripts/verify-suite.js --network <net>` retries from the deployments file, skipping what is already verified.

## Prerequisites

- Node.js 18+ and npm.
- `config.js` in the repo root (gitignored) exporting `INFURA_API_KEY`, `SEPOLIA_PRIVATE_KEY` and `PRIVATE_KEY` (hex, without `0x`). `hardhat.config.js` requires it even for local runs.
- For the indexer harnesses: Python 3 with the indexer's requirements, the Firebase CLI (Firestore emulator), and the indexer's service-account files (`homebase.json`, `secrets/trustless.json`). The UI harness also needs Flutter and chromedriver.

## Build and test

```bash
npm install
npx hardhat compile          # solc 0.8.26, cancun, optimizer 200 runs, viaIR
npx hardhat test             # all tests
npx hardhat test test/security.test.js
```

`npm test` is a placeholder in `package.json` and fails; use `npx hardhat test`.

## Deploy scripts

Run with `npx hardhat run <script> --network <name>`.

| Script | What it does |
|--------|--------------|
| `scripts/deploy-jurisdiction-suite.js` | **Current.** Fresh suite on `ets` or a local node: JurisdictionFactory and the four core implementations it clones (JurisdictionTimelock, Registry, RepToken, HomebaseDAO), project implementations, ModuleCatalog, ModuleProcessor and the [module](modules.md) setups (EconomySetup, ContentCourtSetup, AutonetSetup) with version 1.1 of each published. `CURATOR` hands the catalog and repos to another address. Writes `deployments/<etherlink-shadownet\|localhost>-jurisdiction.json` with the Firestore field mapping, and merges the addresses into the werule indexer's network file `deployments/networks/<Name>.json` (`scripts/lib/network-file.js`) with `fromBlock` set to the deploy's first block. Local dev points the indexer at that folder (`NETWORKS_SOURCE=dir:<this repo>/deployments`); a real network's file is also published to the R2 data bucket (`networks/<Name>.json`) when R2 keys are available (`R2_*` variables or `~/.edge/r2.env`); without them the deploy says how to publish it later (`python networks.py put`) |
| `scripts/deployProjectImplsShadownet.js` | Redeploys only `NativeProject` and `ERC20Project` (refuses any chain but 127823). Update `nativeProjectImpl` / `erc20ProjectImpl` in Firestore afterwards. Pre-modules suite only: with the module suite, new economies take the implementations held by `EconomySetup`, so a project change needs a new EconomySetup version (existing economies switch by proposal with `setImplementations`) |
| `scripts/deploy-autonet-jurisdiction.js` | Autonet jurisdiction on the suite from `deployments/<network>-jurisdiction.json`: `deployCore`, `EconomySetup.prepareInstallation`, `AutonetSetup.prepareInstallation`, then `finalize` attaching both, no follow-up proposals. See [autonet.md](autonet.md#genesis-autonetsetup) |
| `scripts/deploy-autonet-rep-claim.js` | A standalone AutonetRepClaim, a clone initialized in the transaction that creates it through `CloneMaker.cloneAndCall` (`scripts/lib/clone.js`; `IMPL_ADDR` and `CLONE_MAKER_ADDR` reuse a deployed implementation and maker); prints the governance calldata it needs |
| `scripts/updateFirestoreShadownet.js`, `backupFirestoreAddresses.js` | Write / back up Firestore address docs |

Older one-off scripts (`redeploy*`, `check*`, `debug*`, `updateTrustlessFactory.js` and similar) are historical and target previous deployments or removed factories.

Factory timing units: `CoreParams.votingDelay` and `votingPeriod` are **minutes** (multiplied by 60 on-chain, timestamp clock); `executionDelay` (the timelock delay) is **seconds**. `deploy-autonet-jurisdiction.js` takes seconds via env and converts.

## Local end-to-end harnesses

### `scripts/e2eLocal.js`

Contracts-only smoke run against a live node. **Being ported:** it still deploys the removed TrustlessFactory and does not run against the current contracts until the port lands.

```bash
npx hardhat node
npx hardhat run scripts/e2eLocal.js --network localhost
```

Deploys the factory suite, creates an economy DAO, sets parities with werule's encoding (`parity * 10^(36 - decimals)`), runs a native and a 6-decimal ERC20 project with immediate release, and checks: Economy admin frozen, cooling-off at least the fixed minimum, treasury platform fees, and contractor and backer REP. Prints `PASS`/`FAIL` per check and exits non-zero on any failure.

### `scripts/indexer-e2e/` (contracts plus the werule indexer)

Runs the werule indexer ([EightRice/werule-indexer](https://github.com/EightRice/werule-indexer)) against its own hardhat node and a scratch document store, never the main local stack (hardhat 8545 is refused).

| File | Role |
|------|------|
| `run.sh <werule-indexer dir> [--replay]` | Needs `npx hardhat node --port 8546` and `E2E_RPC_URL=http://127.0.0.1:8546`. Wipes the run's store (`out/store.sqlite`), runs `deploy.js` and `seed_network.py`, starts the indexer (`app.py Localhost --no-alerts`), runs `events.js` and `legacy.js`, waits until the indexer log is quiet, then runs `verify.py`; then the downtime phase. `--replay` rewinds both checkpoints to block 1, restarts the indexer and verifies again to catch double counting |
| `deploy.js` | Deploys the factories and project implementations to the local node; writes `out/deployment.json` in the network file's shape (the `contracts/<network>` document) |
| `seed_network.py` | Writes `out/deployment.json` as the network file `out/networks-src/networks/Localhost.json`, which the indexer reads through `NETWORKS_SOURCE` |
| `events.js` | Emits every DAO and project event type the indexer handles (standard and economy DAOs; proposals through execute; delegation; project flows) and records expectations in `out/manifest.json` |
| `verify.py <werule-indexer dir>` | Compares the store's documents (`idaosLocalhost`, members, proposals, votes, registry, economy and project docs, activity) with the manifest. `PASS`/`FAIL` lines, exit 1 on any failure |
| `ui.sh <werule-indexer dir> <app dir> <integration test>` | UI write flows on the MAIN local stack (needs `E2E_ALLOW_MAIN_STACK=1`) and chromedriver (port 4444). Restarts the hardhat node so chain time matches the browser, wipes the main store and local-edge files, deploys (writing `deployments/networks/Localhost.json`), runs `python dev.py` (indexer, publisher, file server 8788, Worker 8787), runs `ui_setup.js`, then `flutter drive` on Chrome with the addresses passed as `--dart-define`s |
| `rehearse.sh <werule-indexer dir> <werule dir> [integration test]` | The owner's path headless, never on the main stack: its own chain (8546) and `dev.py --e2e` (8798, 8797, its own store), werule mirrored into `REHEARSAL_APP_DIR` (default `../werule-rehearsal`, overwritten) and `rehearsal_test` driven in Chrome |
| `ui_setup.js` | On a fresh chain without time travel: an economy DAO for trustless flows and a standard DAO with an open proposal for werule voting. Writes `out/ui.json` |

The shell scripts use PowerShell to stop the indexer and free ports, so they are written for Git Bash on Windows.
