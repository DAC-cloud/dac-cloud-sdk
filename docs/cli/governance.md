# Governance Guide

DAC Cloud uses on-chain governance at two levels:

- **DAC governance** — MainToken (or WrappedMainToken) holders propose / vote / execute
  on DAC-level decisions.
- **Deal governance** — StakedAgent token holders (agents staked into a specific deal)
  govern that deal's internal state.

Both follow the same three-step pattern, with a few critical timing rules.

## The Propose → Vote → Execute Flow

```
        ┌────────┐        ┌───────┐        ┌────────────┐
        │ propose│ ─────► │ vote  │ ─────► │  execute   │
        └────────┘        └───────┘        └────────────┘
            │                 │                  │
   creates VotingProposal     │            within validity
   indexer records it         │            window after quorum
                              │
                  quorum auto-resolves
                  (Proposal._checkAndEmitResolution)
```

### Step 1 — Propose

```bash
# DAC-level
dac propose <type> [args...] --dac 0x<dac>

# Deal-level
dac deal propose <type> [args...] --deal 0x<deal>
```

A new `VotingProposal` contract is deployed and recorded in the indexer. The response
includes `proposalId` (numeric, per-scope) and `proposalAddress`.

> **Proposals read votes at the second before their creation.** The creator's votes and
> the votable supply must both exist at `block.timestamp - 1`. Fund, delegate, wrap or
> stake at least one block before the first proposal; otherwise creation reverts
> `NoVotingPower` (no votable supply yet) or `InsufficientBalance` / `NotEnoughBalance`
> (creator's past votes). Funding an account and proposing from it cannot be batched in
> one transaction. On a failed `dac propose` the CLI reports the votes the contract saw.
> On anvil nothing is mined between transactions, so mine a block one second later
> (`evm_increaseTime 1` + `evm_mine`) before proposing.

> **Opening a proposal can lock votes.** With `qualification > 0` the creator's
> qualifying votes (`votableSupply × qualification`) are locked on the governance token
> until voting can no longer be running; a `cast-veto-deal` creator is always locked
> (0.1% floor). See [Vote locks](#vote-locks).

### Step 2 — Vote

```bash
dac vote proposal <proposalId> <support>      --dac 0x<dac>
dac deal vote proposal <proposalId> <support> --deal 0x<deal>
```

`support` is one of `true`, `false`, `1`, `0`, `yes`, `no`. Voting power is the
voter's votes at the proposal's snapshot. Every snapshot is a timestamp — native,
hybrid and deal proposals alike; nothing in governance is denominated in blocks.

> **Voting opens the second after creation.** Native and deal proposals snapshot at the
> creation timestamp **minus one**: vote weight is `getPastVotes(voter, creation - 1)`,
> so tokens received in the creation second do not vote on that proposal. A vote in the
> creation second reverts `VotingNotStarted`. Creating a proposal and voting on it
> cannot be batched in one transaction.

### Step 3 — Execute

```bash
dac execute <proposalId>      --dac 0x<dac>
dac deal execute <proposalId> --deal 0x<deal>
```

## Execution Validity Window

**The single most important governance rule.**

Proposals auto-resolve **the moment quorum is reached** during voting — not when the
voting period ends. The contract emits a resolution event and sets `resolutionTime` to
the timestamp of the deciding vote. A proposal that runs out of time instead is stamped
with `resolutionTime = endTime`, whenever and by whoever it is first touched afterwards:
the execution window never depends on who observes the result.

The execution window is:

```
[resolutionTime, resolutionTime + executionValidityDuration]
```

Implication: for a deal with `votingDuration = 7 days` and
`executionValidityDuration = 1 day`, if quorum is reached on day 1 the proposal must be
executed **within the next day**, even though "voting" technically continues until day 7.

**Practical rules:**

1. **Don't wait for `endTime`** — execute as soon as the deciding vote lands.
2. **Vote smallest-first when quorum is close** — once quorum is met, subsequent votes
   are rejected. If multiple voters need to contribute and total voting power is just
   above quorum, sort voters by power ascending.
3. **For local testing**, advance only a short time between vote and execute (the QA
   harness uses 100s), not `votingDuration`.

## Voting Parameters

| Parameter | Description | Typical |
|-----------|-------------|---------|
| `quorumPercent` | Minimum participation for a normal proposal | 10-50% |
| `blockingPercent` | "No" votes needed to block (>= quorum threshold) | 25% |
| `highQuorumPercent` | Elevated quorum for governance-config proposals | 50-75% |
| `votingDuration` | Voting window (seconds). Defines the max window; quorum can end it early | 3600 (test) to 7d (prod) |
| `qualification` | Share of votable supply the creator's votes must exceed to propose | 0-5% |
| `executionValidityDuration` | Execution window after resolution | 86400 (1 day) |

**Bounds** (DAC and deal voting configs, and the voting slice of a hybrid strategy —
outside them the contracts revert `InvalidVotingConfig`, and the SDK builders refuse to
encode):

- `quorumPercent`, `highQuorumPercent`: 0.1% to 100% (`1e15` to `1e18`), and
  `quorumPercent <= highQuorumPercent`
- `blockingPercent`: `0` (off), or 0.1% to 100%
- `votingDuration`, `executionValidityDuration`: 1 second to 365 days
- `qualification`: 0 to 50%. The check is strict (`creatorVotes > supply × qualification`),
  so with `qualification = 0` one unit of delegated votes is still required
- hybrid only: `voteRetentionPercent <= 100%`, `voteLockDuration <= 365 days`, and a
  non-zero `voteLockDuration` needs a non-zero `voteRetentionPercent`

Percents are scaled by `1e18` on-chain. The CLI takes human percents (`50`) and scales
them; a raw `50` passed to the SDK as `defaultQuorum` now reverts DAC deployment — the
floor exists to catch exactly that unit mistake.

**Constraint:** if `blockingPercent = 0`, both `blockingOnAllProposals` and
`blockingOnHighQuorum` must be `false`.

Quorum and blocking thresholds **round up** (`ceil(total × percent)`). If the votable
supply at a proposal's snapshot is zero, the proposal resolves as **rejected**
(`resolvedWithoutElectorate` in the indexer).

## DAC Proposal Types — High vs Normal Quorum

**High-quorum DAC proposals** (use `highQuorumPercent`):

- All governance-config: `update-voting-config`, `update-governance-strategy`,
  `update-deal-creation-config`, `update-governance-oracle`, `update-legal-wrapper`
- Treasury reserve: `mint-main-tokens`, `burn-main-tokens`, `toggle-dividends`
- Dividends: `dividend-payout`
- Modules: `add-module`, `remove-module`
- Equity issuance: `capital-call` (high quorum and blockable in both DAC modes — it
  issues votable tokens, or sells treasury tokens, to any recipient at any price)

**Normal-quorum DAC proposals**: most token/agent/deal-interaction types
(`mint-agent-tokens`, `recover-deal`, `deal-message`, `challenge-deal`, etc.).

See [DAC Commands → propose](./dac-commands.md#propose-proposaltype-args) for the full type list.

## Deal Proposal Types — Pre-Approval Subset

Three deal proposal types can be created **before** the deal is approved:

- `update-voting-config`
- `toggle-whitelist`
- `toggle-early-returns`

All other types require the deal to be active (`DealIsNotApproved` error otherwise).

## Agent-Deal Proposal Types — Quorum Classes

Proposals of a `core:agent-deal` (the home DAC acting inside a host DAC):

- **High quorum, veto**: `host-stake`, `host-approve-stake`, `host-create-deal`
- **Default quorum, blocking**: `host-create-proposal`, `host-vote`, `host-unstake`
- **Default quorum**: `host-claim-reward`, `host-invite`, `return-asset`

See [Deal Commands → Agent-deal proposal types](./deal-commands.md#agent-deal-proposal-types).

## Hybrid Governance (Existing-Token DACs)

Existing-token DACs use multi-phase voting because token holders may not have wrapped.

```
┌────────────────────────────┐
│   Proposal Created          │
└─────────────┬──────────────┘
              │
              ▼
       ┌─────────────────┐
       │  PrimaryVoting  │ ← Oracle publishes snapshot before deadline
       └──────┬──────────┘   • Wrapped holders vote directly
              │              • Unwrapped holders vote via `vote-merkle`
              │
   no snapshot by deadline?
              │
              ▼
       ┌─────────────────┐
       │ FallbackWarmup  │ ← `proposal begin-warmup` (wrapped-only DACs start here)
       └──────┬──────────┘
              │
   warmup duration passed?
              │
              ▼
       ┌─────────────────┐
       │ FallbackVoting  │ ← `proposal activate-fallback` (or first vote auto-activates)
       └──────┬──────────┘   • Only wrapped holders vote (MainToken balance)
              │
              ▼
       ┌─────────────────┐
       │   Resolution     │
       │   Execute        │
       └─────────────────┘
```

**Phases follow a fixed schedule.** Every time below follows from the creation time,
the strategy durations frozen on the proposal and, for the primary path, the oracle's
publication time — never from the transaction that happens to apply a transition:

| Phase | Starts | Ends |
|-------|--------|------|
| `AwaitingOracleSnapshot` | creation | `oracleSnapshotDeadline = creation + oraclePublishDeadline` |
| `PrimaryVoting` | the oracle snapshot's `publishedAt` | `publishedAt + votingDuration` |
| `FallbackWarmup` | the oracle deadline after a miss; creation in wrapped-only mode; the trigger time for an emergency fallback or a `begin-warmup` on a deactivated oracle before its deadline | `fallbackSnapshotTime = start + fallbackWarmupDuration` |
| `FallbackVoting` | `fallbackSnapshotTime` | `fallbackSnapshotTime + fallbackDuration` |
| `Resolved` | — | `resolutionTime` = the deciding vote's time, or the voting phase's end when it ran out |

What follows from it:

- **Voting windows are fixed, not opened by the first vote.** Fallback voting runs for
  `fallbackDuration` from the snapshot whether or not anyone activated it; a vote after
  the window reverts `VotingEnded`, and the first state read then resolves the proposal
  with `resolutionTime = phaseEndTime`. An execution attempt after `resolutionTime +
  executionValidityDuration` reverts `ProposalNotExecutable`. Do not leave a proposal
  sitting past its window.
- **A timely snapshot is always honoured.** A snapshot published no later than the
  (inclusive) deadline puts the proposal in primary voting from `publishedAt`, with no
  activation call. `proposal activate-primary`, `begin-warmup` and `activate-fallback`
  are optional pokes that record the scheduled transition. `begin-warmup` reverts
  `NotAllowed` while a timely snapshot exists, even after the deadline. Publish early:
  primary voting runs `votingDuration` from publication whatever happens later.
- **Oracle deactivation does not move proposals by itself.** A snapshot published in
  time stays binding. Proposals that are awaiting or in primary voting leave it only
  through `proposal trigger-fallback` (anyone, once the oracle is inactive for the DAC):
  primary votes are discarded and warmup starts at the trigger. A proposal without a
  timely snapshot can be sent to warmup at once with `begin-warmup`.
- **A failing oracle reads as no oracle**: fallback at the deadline. It cannot freeze a
  proposal.

**Transitions are still lazy, so the recorded phase can lag.** A proposal nobody touches
emits nothing, and the proposal's `isResolved()`, `outcome()`, `isExecutableNow()`,
`isExecutionExpired()` and `executionDeadline()` getters are not `view` — any of them
(and any vote) applies every transition that is due. `dac proposal state` therefore
reports two things: `currentPhase`, the last phase recorded on-chain, and
`effectivePhase` (with `effectivePhaseStartTime` / `effectivePhaseEndTime`, `votingOpen`
and the full `schedule`), where the schedule puts the proposal at chain time. Use the
effective phase for UI and alerts. `outcome()` reverts `NotResolved` before a voting
phase is active; check `isResolved()` first (the SDK's `getProposalResolution` does both
via simulation). A vote or state read on a proposal still awaiting its oracle needs
about 0.33M gas of headroom for the isolated oracle read (`InsufficientGas` otherwise);
gas estimation accounts for it.

**The warmup snapshot is fixed and public from the start of warmup**, so holders can
wrap and delegate during it; wrapped votes at `fallbackSnapshotTime` are the fallback
electorate. During `FallbackWarmup`, `dac proposal state` reports `phaseEndTime` equal to
`snapshotTime`. (On-chain, `phaseEndTime()` reads `0` during warmup; use
`fallbackSnapshotTime()` there.)

**Important:** during PrimaryVoting, the same wallet can cast **both** a wrapped vote
(`vote proposal`) and a Merkle vote (`vote-merkle`) — they tally separately because
they represent different voting bases (wrapped balance + unwrapped snapshot share).

**Computing `snapshotTime`** for `oracle publish`: it must equal the proposal's
`primarySnapshotTime` — the creation timestamp minus one second — which you can read
from `indexer.proposals.snapshotReference`. Build the Merkle tree from underlying
balances at the last block whose timestamp is at or below it (on chains with sub-second
blocks several blocks share a timestamp; take the last one).

See [Existing-Token DAC Guide](../guides/existing-token-dac.md) for the full flow.

## DAC Challenge (Veto)

When a deal has `vetoEnabled = true` (or has run `propose enable-veto-right`), the DAC
can veto any specific deal proposal:

```bash
# 1. Agent creates a deal proposal
dac deal propose toggle-early-returns true --deal 0x<deal>

# 2. DAC challenges it
dac propose challenge-deal <dealNumericId> <dealProposalId> --dac 0x<dac>
dac vote proposal <id> true --dac 0x<dac>
dac execute <id> --dac 0x<dac>

# 3. Deal proposal is now permanently blocked
dac deal execute <dealProposalId> --deal 0x<deal>   # reverts ProposalNotExecutable()
```

### Challenge state machine

**The challenge is registered the moment the DAC `propose challenge-deal` transaction
lands — not when the DAC vote passes or executes.** Filing a challenge immediately flips
`dealProposal.challenged=true` and suspends execution. The DAC vote then determines
whether the block becomes permanent or eventually lifts:

| Challenge state | Effect on deal proposal execution | Revert reason |
|---|---|---|
| No challenge | Available at `resolutionTime` (normal) | — |
| **Filed, unresolved** | Blocked indefinitely | `ProposalNotExecutable()` |
| **Resolved, failed** (voted down, where blocking permits) | Available at `max(deal.resolutionTime, challenge.resolutionTime)` | — |
| **Resolved, passed, NOT executed, NOT expired** | Blocked indefinitely | `ProposalNotExecutable()` |
| **Resolved, passed, EXECUTED** | Permanently blocked | `ProposalNotExecutable()` |
| **Resolved, passed, NOT executed, EXPIRED** (lapsed) | Available at challenge's `executionDeadline` | — |

The "lapsed challenge" outcome means a DAC that fails to enact its veto within
`executionValidityDuration` after passing the vote loses the block — the deal proposal
becomes executable again.

### Revert distinction (debugging)

Deal-level reverts first; governance-wide ones are listed under
[Errors added by the hardening round](#errors-added-by-the-hardening-round).

When `dac deal execute <id>` reverts, the cause depends on which check failed:

- **`VoteNotPassed()`** — the deal proposal didn't reach quorum (or hasn't resolved yet).
  Sort voters smallest-first to avoid quorum-cutoff cases.
- **`ProposalNotExecutable()`** — quorum was reached, but the proposal is blocked by an
  active or executed DAC challenge.
- **`ProposalAlreadyExecuted()`** — already executed once.

Inspect `dealProposal.passed` and `dealProposal.challenged` in the indexer to disambiguate.

### Other notes

- **Challenges are single-shot** — a second `propose challenge-deal` on the same deal
  proposal reverts with `ProposalAlreadyChallenged()`. The challenge proposal itself
  may be filed any time before the deal proposal has executed or expired.
- **Challenge creator threshold** — the creator must hold `max(qualification, 0.1%)` of
  the DAC's votable supply.
- **`strike-out-agent` is "always challengeable"** — the DAC can challenge it regardless
  of the deal's `vetoEnabled` flag, on the theory that removing a stakeholder is severe
  enough that the DAC always gets a final say.

## Multi-Voter Quorum Patterns

When several voters must participate:

```
Voter A: 30%
Voter B: 25%
Voter C: 20%   ← votes first
Voter D: 15%   ← votes second
                quorum = 50%, hits after C+D = 35%? no
                B votes third → 60% total, quorum hit, resolved
                A's vote (if cast last) is rejected
```

**Rule:** sort voters by voting power **ascending**. This ensures the largest holder
isn't excluded by an unexpected mid-vote resolution. The QA harness implements this
pattern in `dealProposeVoteExecuteQuorum`.

## Receipt Verification

`writeContract` returns a transaction hash even when the underlying transaction
reverts. The CLI uses a `submitWrite` helper that:

1. Estimates gas, then writes with a **50% buffer** to absorb ERC20Votes checkpoint
   variance (63/64-rule attrition during voting checkpoints), capped at 2^24 gas
   (Base's per-transaction limit).
2. Waits for the receipt and checks `status === "success"`, throwing if not.

This makes the CLI's `txHash` output reliable for standard flows. For low-level paths
that bypass `submitWrite` (rare), re-read state via `dac view ...` to confirm.

## Related

- [DAC Commands](./dac-commands.md)
- [Deal Commands](./deal-commands.md)
- [Native DAC Guide](../guides/native-dac.md)
- [Existing-Token DAC Guide](../guides/existing-token-dac.md)
- [Deal Lifecycle Guide](../guides/deal-lifecycle.md)

## Vote locks

`MainToken` and `WrappedMainToken` can pin voting power. A lock is `(amount, until)` on
an account: while `block.timestamp <= until`, any operation that would take the
account's votes below `amount` reverts `VotesLocked` — a transfer, burn, unwrap or
re-delegation, by the account **or by anyone who delegated to it** (a delegator's tokens
can be stuck behind its delegate's lock). Votes above the locked amount move freely.
Locks merge to the larger amount and the later expiry, and expire on their own.

| Situation | Amount | Until |
|-----------|--------|-------|
| Creating a DAC proposal with `qualification > 0` | `votableSupply(creation − 1) × qualification` | native: `creation + votingDuration`; existing-token, wrapped-only: `creation + fallbackWarmupDuration + fallbackDuration`; existing-token, oracle-primary: `creation + oraclePublishDeadline + max(votingDuration, fallbackWarmupDuration + fallbackDuration)` |
| Creating `cast-veto-deal` / `challenge-deal` | `votableSupply × max(qualification, 0.1%)` | same |
| Casting a wrapped vote in an existing-token DAC with `voteRetentionPercent > 0` | `ceil(voteWeight × voteRetentionPercent)` | `voteTime + voteLockDuration` |

A lock stays for its whole period even if the proposal resolves early. Deal proposals
(on `StakedAgent`) set no locks; Merkle votes are not affected by retention.

**Wrapped votes under retention.** `dac vote proposal` on a hybrid proposal reverts
`VotesLocked` when the voter's current votes are below `ceil(weight × voteRetention)`,
where `weight` is its votes at the phase snapshot. The retention settings are the ones
frozen on the proposal at creation. The CLI checks this before sending and reports the
`lockedVotes` and `voteLockDuration` the vote set.

```bash
# Votes, own lock, the delegate's lock and what can move right now
dac locked-votes 0x<account> --dac 0x<dac>

# Lock history and per-account lock state from the indexer
dac view vote-locks --dac 0x<dac>
dac view governance-accounts --dac 0x<dac>
```

`transferable = min(balance, votes(delegate) − lockedVotes(delegate))`; an account that
has not delegated is not affected. Before delegating to an account that opens
proposals, expect your tokens to share its locks.

## Errors added by the hardening round

| Error | Meaning |
|-------|---------|
| `VotingNotStarted()` | Vote in the proposal's creation second; vote from the next block |
| `VotesLocked()` | A move would take votes below a lock, or the account no longer holds the votes a new lock needs |
| `CapitalCallExpired()` | Capital call past its expiry, or proposed with an expiry that is not in the future |
| `ZeroStake()` | Stake of zero |
| `HoldersLimitReached()` | The deal already admitted 100 distinct stakers over its lifetime |
| `DividendClaimWindowClosed()` | Dividend claim more than 365 days after the payout was executed |
| `DividendClaimWindowOpen()` | `sweep-dividend` before the claim window closed |
| `InsufficientGas()` | Not enough gas headroom for a kernel hook: estimate, or use at least 8,000,000 for evaluations (a close needs its 5M stipend) and 3,000,000 for capital returns; on a deal approval, an evaluator activation hook ran out of gas (raise the limit) |
