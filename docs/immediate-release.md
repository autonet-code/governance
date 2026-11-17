# Immediate Release

Backers can mark part of each contribution as **immediate**: it is paid to the contractor when the contract is signed, as operating capital. The rest is **locked** in escrow until the project closes. Backers price their trust in the contractor through the split.

Implemented in `contracts/NativeProject.sol` and `contracts/ERC20Project.sol`; the cap lives on `contracts/Economy.sol`. For the full project lifecycle see [economy.md](economy.md); for the parameter see [registry-settings.md](registry-settings.md).

## Rules

| Rule | Behaviour |
|------|-----------|
| Cap | Each contribution's `immediateBps <= economy.maxImmediateBps()`. Default 2000 (20%), DAO-settable up to 5000 (50%) via `setMaxImmediateBps` |
| Fees | The immediate payout pays no platform fee. The author's fee is paid on the whole amount, and the rest goes to the contractor |
| Reputation | None. An advance is paid before any work and outside the dispute window, so it earns the contractor, the author and the backer no REP |
| Disputes | A backer can dispute only their locked amount. A backer with nothing locked cannot dispute |
| Arbiter fee base | The disputed locked amount: a backer's deposit is `locked * arbitrationFeeBps / 10000` |
| Before signing | Withdrawals return the full contribution, immediate included |
| DAO veto before signing | Backers get the immediate portion back too |
| After signing | Immediate funds are gone for good; no outcome claws them back |
| Defaults | Plain `sendFunds()`, native `receive()`, and the author's funding at `createProject` are 0% immediate |

## Functions

```solidity
// NativeProject
function sendFundsWithImmediate(uint immediateBps) public payable;
function sendFunds() public payable;                  // 0% immediate

// ERC20Project (caller approves the project first)
function sendFundsWithImmediate(uint256 amount, uint immediateBps) public;
function sendFunds(uint256 amount) public;            // 0% immediate
```

Allowed in Open and Pending. Emits `SendFunds(who, amount, immediateBps)`.

## Accounting

Per backer, amounts are stored rather than derived, so repeated contributions with different splits accumulate exactly:

```solidity
struct Contribution { uint total; uint immediate; uint locked; }
mapping(address => Contribution) public contributions;

uint public totalImmediate;     // sum of immediate portions
uint public totalLocked;        // sum of locked portions
uint public immediateReleased;  // set to totalImmediate at signing; 0 means never signed
```

`immediate = amount * immediateBps / 10000`, `locked = amount - immediate`.

At `signContract()`: `immediateReleased = totalImmediate`, the author receives `totalImmediate * authorFeeBps / 10000` and the contractor the rest. Nothing goes to the treasury and nothing is written to the ledger. The contractor puts nothing down. `ImmediateFundsReleased(contractor, net)` reports the contractor's net.

## After close

A closed project only distributes locked funds. Only the locked part of a contribution can be disputed, and `percent` (arbiter or DAO ruling) applies to the disputed locked shares, not to the original total, so immediate funds are not counted against the contractor's share:

```
cancelled, expired or vetoed before the dispute window closed:
                  backer exit = locked   (+ immediate, if the contract was never signed)
share not disputed:
                  backer exit = 0        (the locked share is the contractor's)
share disputed:   backer exit = locked * (100 - percent) / 100
                  (percent is 0 when the contractor doesn't contest or the arbiter doesn't rule in time)
```

What the backer spent, `spentBy(backer)`, never includes the immediate portion. That is the basis for the backer's REP (see [economy.md](economy.md#reputation)).

## Example

Backer A gives 6,000 at 20% immediate, backer B gives 4,000 at 0%. Platform and author fees 1%, arbitration fee 10%.

| | A | B | Total |
|---|---|---|---|
| Immediate | 1,200 | 0 | 1,200 |
| Locked (what each can dispute) | 4,800 | 4,000 | 8,800 |

At signing the contractor receives 1,200 - 12 author = 1,188.

The contractor declares the work done. A disputes (deposit 480) and B doesn't: B's 4,000 is the contractor's when the window closes. The contractor contests (deposit 480) and arbitration ends at 50%: the contractor gets 2,400 of A's share and 240 of the deposit back; A gets 2,400 and 240 back. For REP, A spent 2,400 + 240 = 2,640 and B spent 4,000; A's 1,200 advance counts for nobody.

## Risks and mitigations

| Risk | Mitigation |
|------|-----------|
| Contractor takes the advance and disappears | Backer chose the exposure; cap bounds it; a veto proposal registered during cooling-off holds signing until decided (see [economy.md](economy.md#dao-proposal-holds)) |
| Contractor's sock puppet funds the project to control the outcome | There is no vote: each backer decides for their own locked share, so a sock puppet decides only for its own money |
| REP farming via immediate release plus `reimburse()` | The immediate portion earns no REP (and pays no platform fee), so the cycle mints nothing. REP comes only from locked shares, which wait a dispute window where a veto can stop them (`test/security.test.js`) |
| Arbitration leaves the contractor over-advanced | Accepted: the ruling splits only the locked pool; the advance is the backer's sunk risk |
