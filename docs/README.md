# Docs index

The specification of the On-Chain Jurisdiction contracts. For the overview, start at the repo-root [`README.md`](../README.md), which reads as the paper and links into these docs section by section.

**Status (October 2026): beta on testnet.** The pre-modules suite is deployed on Etherlink Shadownet (chainId 127823), pending a redeploy of the module architecture these docs describe; the Ghostnet testnet is retired. Addresses and deploy flow: [`deployments.md`](deployments.md).

## Specification

| Doc | What it covers |
|-----|----------------|
| [`architecture.md`](architecture.md) | Contract graph, JurisdictionFactory deployment flow (core and module contracts as clones of fixed implementations), how the indexer and the two web apps consume events. |
| [`governance.md`](governance.md) | Governor, Timelock, Registry, RepToken (non-transferable), delegation, reward epochs. |
| [`economy.md`](economy.md) | The trustless economy: project lifecycle, cooling-off, escrow, platform fees, backer voting, arbitration, appeals, reputation accrual. |
| [`immediate-release.md`](immediate-release.md) | Releasing part of a contribution to the contractor at signing. |
| [`registry-settings.md`](registry-settings.md) | Economy parameters and Registry keys (module entries, the parity convention). |
| [`autonet.md`](autonet.md) | The autonet module: the value index the Substrate is paid in, AutonetRepClaim, ToolBond, the genesis flow, and the integration tests against the real autonet contracts. |
| [`modules.md`](modules.md) | Jurisdiction modules (economy, content court, autonet): setups, repos and catalog, prepared by anyone, attached at origination or by proposal. |
| [`content-court.md`](content-court.md) | ContentCourt: REP-weighted labels on third-party content, signed off-chain by extension keys, contested cases with commit-reveal votes and DAO appeal. |
| [`security.md`](security.md) | Threat model and the on-chain mitigations for each threat. |
| [`technical-reference.md`](technical-reference.md) | Functions, parameters, constants, events and access control per contract. |
| [`deployments.md`](deployments.md) | Deployed addresses, deploy scripts, networks, and the local end-to-end harness. |

## Reference

| Doc | What it covers |
|-----|----------------|
| [`firestore-schema.md`](firestore-schema.md) | Firestore layout the indexer writes and the trustless.business app reads. |
| [`existing-solutions.md`](existing-solutions.md) | Kleros, Aragon Court and other decentralized justice systems, and how this design differs. |
