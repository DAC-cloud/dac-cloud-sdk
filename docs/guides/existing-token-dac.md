# Guide: Existing-Token DAC

An existing-token DAC lets holders of a deployed ERC20 participate in DAC governance
without migrating their tokens. The DAC wraps the underlying token 1:1 into a
`WrappedMainToken` (ERC20Votes) and uses a `GovernanceOracle` to support voting by
unwrapped holders via Merkle snapshots.

```
Existing ERC20  ───►  Wrap  ───►  WrappedMainToken (ERC20Votes)
                                          │
                                  GovernanceOracle
                                  (Merkle snapshots)
```

- **Wrapped holders** vote directly via their WrappedMainToken balance.
- **Unwrapped holders** vote via Merkle proofs published by the oracle.
- **Fallback** path: if no oracle publishes a snapshot in time, voting falls back to
  wrapped-only after a warmup (a duration in seconds, like every governance parameter).

## Differences from Native DAC

| | Native | Existing-Token |
|--|--------|----------------|
| Governance token | Fresh MainToken minted by factory | WrappedMainToken (1:1 around underlying) |
| Founder allocation | `--allocation` minted to founder | None — founder must `wrap` to gain voting power |
| Supply cap | `--max-supply` | Bounded by underlying token's circulating supply |
| Treasury seed | None at creation; deposit separately | `--treasury-seed-amount` of underlying wraps into treasury |
| Deal `rewardsLimit` | Backed by `mainTokenMaxSupply` headroom; minted at claim | Backed by **WrappedMainToken already in the treasury**; locked at approval, **transferred at claim**. Pre-fund via `--treasury-seed-amount` or `dac deposit-treasury --token <WMT>` |
| Governance proposals | Single voting phase | Multi-phase: PrimaryVoting → FallbackWarmup → FallbackVoting |

## 1. (Optional) Deploy a Governance Oracle

If your DAC will support oracle-snapshot voting:

```bash
dac oracle deploy 0x<admin-address> --config ./config.env --pretty-print
# optionally pass an initial publisher: dac oracle deploy <admin> <publisher>
```

Output includes the oracle address.

If you skip the oracle, the DAC operates in **fallback-only** mode — proposals start
directly in `FallbackWarmup` and wrapped holders vote once the warmup duration has passed.

## 2. Create the DAC

```bash
dac create-existing-token \
  --name "Wrapped Token DAC" \
  --description "Governance for existing token holders" \
  --symbol "WDAC" \
  --underlying-token 0x<existing-erc20> \
  --treasury-seed-amount 1000000000000000000000 \
  --quorum-percent 50 \
  --blocking-percent 25 \
  --high-quorum-percent 75 \
  --voting-duration 3600 \
  --qualification 0 \
  --execution-validity-duration 86400 \
  --oracle-publish-deadline 600 \
  --fallback-warmup-duration 600 \
  --fallback-duration 3600 \
  --governance-oracle 0x<oracle-address> \
  --auto-delegate --auto-approve \
  --config ./config.env --pretty-print
```

Key flags:

| Flag | Description |
|------|-------------|
| `--underlying-token` | Existing ERC20 to wrap |
| `--treasury-seed-amount` | Underlying tokens wrapped into the DAC treasury at creation |
| `--governance-oracle` | Oracle address (omit for fallback-only) |
| `--oracle-publish-deadline` | Seconds the oracle has to publish after proposal creation |
| `--fallback-warmup-duration` | Warmup in seconds before fallback voting opens (default `86400`, one day). The fallback snapshot is the warmup's last second |
| `--fallback-duration` | Window during which fallback voting is open |
| `--oracle-primary-enabled` | Set true if oracle voting is primary (else fallback-only) |
| `--blocking-on-all-proposals` / `--blocking-on-high-quorum` | Apply blocking percent rule selectively |
| `--vote-retention-percent` / `--vote-lock-duration` | Vote retention (default off): the share of a wrapped vote's weight the voter must still hold when voting, and how many seconds that share then stays locked. A thin wrapped float with a short warmup and no retention is the configuration to avoid: capital can wrap, vote and leave |
| `--auto-approve` | Approve underlying ERC20 to wrapper before treasury seeding |

> **Constraint:** if `blockingPercent = 0`, both `blockingOnAllProposals` and
> `blockingOnHighQuorum` must be `false`.

## 3. Wrap Tokens

Token holders convert their existing ERC20 into voting-capable WrappedMainTokens:

```bash
dac wrap --amount 500000000000000000000 --dac 0x<dac> --auto-approve
```

`--auto-approve` performs the underlying-token approve to the WrappedMainToken contract
before wrapping.

To unwrap:

```bash
dac unwrap --amount 250000000000000000000 --dac 0x<dac>
```

An unwrap (like a transfer or re-delegation) reverts `VotesLocked` when it would take
the votes of your delegate below a live vote lock — your own lock from opening a
proposal or casting a retained vote, or the lock of the account you delegated to.
`dac locked-votes 0x<account> --dac 0x<dac>` shows the lock and what can move.

A DAC has no votable supply until someone other than the treasury has wrapped: the
treasury seed is controlled and does not vote. Proposals (including the approval
proposal `deal create` opens) revert `NoVotingPower` until a holder wrapped at least one
block earlier.

> Founders need to wrap to acquire voting power — `create-existing-token` does **not**
> allocate tokens to the founder. Pair `--auto-delegate` at creation with a follow-up
> `wrap` to be able to propose immediately.

## 4. Hybrid Governance Flows

### Happy Path: Oracle Available (Primary Voting)

```bash
# 1. Create proposal
dac propose mint-agent-tokens 100000000000000000000000 0x<recipient> --dac 0x<dac>
# Note the returned proposalId; the proposal's snapshot is a timestamp.

# 2. Oracle publishes a Merkle snapshot of unwrapped holders' balances at the
#    proposal's primarySnapshotTime (creation timestamp - 1s): the balances after the
#    last block whose timestamp is <= snapshotTime. The merkleRoot covers
#    (index, receiver, amount) leaves.
#    snapshotTime can be read from indexer.proposals.snapshotReference.
dac oracle publish <proposalId> <snapshotTime> 0x<merkleRoot> <totalVotingPower> \
  --governance-oracle 0x<oracle>

# 3. (optional) Record the start of primary voting. A snapshot published by the
#    deadline is honoured without it: primary voting runs voting-duration from the
#    publication time, so publish as early as possible.
dac proposal activate-primary <proposalId> --dac 0x<dac>

# 4. Wrapped holders vote directly
dac vote proposal <proposalId> true --dac 0x<dac>

# 5. Unwrapped holders vote via Merkle proof
dac proposal vote-merkle <proposalId> true <index> <amount> 0x<proof1>,0x<proof2> \
  --dac 0x<dac>
# `--proof` can also be `@./proof.json` referencing a JSON file with a proof array.

# 6. Execute promptly after quorum is reached
dac execute <proposalId> --dac 0x<dac>
```

> **Mixed voting** during PrimaryVoting: the same wallet can cast both a wrapped vote
> (via `vote proposal`) and a Merkle vote (via `vote-merkle`) — they tally separately
> because they represent different voting bases.

### Fallback Path: Oracle Misses Deadline

```bash
# 1. (optional, after oraclePublishDeadline) Record the start of fallback warmup.
#    Warmup starts AT THE DEADLINE whenever this is called, or never called at all.
dac proposal begin-warmup <proposalId> --dac 0x<dac>

# 2. (optional) Once block.timestamp > fallbackSnapshotTime (deadline +
#    fallback-warmup-duration), record the start of fallback voting. Any vote does
#    the same.
dac proposal activate-fallback <proposalId> --dac 0x<dac>

# 3. Wrapped holders vote, inside the window
#    [fallbackSnapshotTime, fallbackSnapshotTime + fallback-duration]
dac vote proposal <proposalId> true --dac 0x<dac>

# 4. Execute
dac execute <proposalId> --dac 0x<dac>
```

> **The schedule is fixed.** Warmup starts at the oracle deadline (at creation for a
> wrapped-only DAC), the fallback snapshot is its last second, and fallback voting runs
> `fallback-duration` from the snapshot — whether or not anyone called the transition
> commands. Holders can wrap and delegate until the snapshot; wrapped votes at that
> second are the fallback electorate. A vote after the window reverts `VotingEnded` and
> the proposal resolves with whatever was cast, so vote inside it. On a local chain,
> advance time past the snapshot (not past the window) before voting.
> Wrapped-only DACs (no oracle) skip step 1: their proposals start in `FallbackWarmup`.

### Emergency Fallback

Deactivating the oracle does not move open proposals: a snapshot published in time
stays binding. For each proposal that is awaiting its oracle or in primary voting:

```bash
dac proposal trigger-fallback <proposalId> --dac 0x<dac>
```

Primary votes are discarded and a fresh, public warmup starts at the trigger time. A
proposal without a timely snapshot can instead be sent to warmup at once with
`proposal begin-warmup`.

## 5. Inspect Proposal State

```bash
dac proposal state <proposalId> --dac 0x<dac>
```

Returns `currentPhase` — the last phase recorded on-chain (`AWAITING_ORACLE_SNAPSHOT`,
`PRIMARY_VOTING`, `FALLBACK_WARMUP`, `FALLBACK_VOTING`, `RESOLVED`) — and `effectivePhase`,
where the schedule puts the proposal at chain time (it adds `VOTING_ENDED` for a window
that has passed but has not been resolved by a transaction yet). Transitions are applied
lazily, so the two differ whenever nobody touched the proposal; use `effectivePhase`,
`votingOpen` and the `schedule` block for timelines and alerts. Vote tallies, the
recorded phase's `snapshotTime` / `phaseEndTime` and execution status are included.

If the votable supply at a phase's snapshot is zero, the proposal resolves as rejected
and `resolvedWithoutElectorate` is `true`.

## 6. Oracle Management

```bash
# Show oracle state from indexer
dac oracle status --dac 0x<dac>

# Grant a publisher role
dac oracle set-publisher 0x<publisher> true --dac 0x<dac>

# Revoke
dac oracle set-publisher 0x<publisher> false --dac 0x<dac>

# Deactivate the oracle entirely (triggers emergency fallback for in-flight proposals)
dac oracle deactivate --dac 0x<dac>
```

To swap to a new oracle, propose `update-governance-oracle <newAddress>`:

```bash
dac propose update-governance-oracle 0x<newOracle> --dac 0x<dac>
dac vote proposal <id> true --dac 0x<dac>
dac execute <id> --dac 0x<dac>
```

## 7. Deal Reward Funding (WrappedMainToken)

Existing-token DACs pay deal rewards in **WrappedMainToken (WMT)** drawn from the
treasury — rewards cannot be minted because the wrapper has a strict 1:1 invariant with
the underlying. This differs from native DACs, where rewards are minted from
`mainTokenMaxSupply` headroom at claim time.

The flow:

```
┌─────────────────────┐         ┌──────────────────┐         ┌───────────────┐
│ Treasury holds WMT  │  ──→    │ Deal approval:   │  ──→    │ Deal claim:   │
│ (seed or donation)  │         │ locks rewardsLimit│        │ transfers WMT │
│                     │         │ → committed      │         │ to agent      │
│ _freeBalance(WMT)   │         │ balances         │         │ committed &   │
│                     │         │                  │         │ balance both  │
│                     │         │                  │         │ decrease      │
└─────────────────────┘         └──────────────────┘         └───────────────┘
```

**Two ways to fund the treasury with WMT:**

1. **At creation** — `--treasury-seed-amount <n>` wraps `n` underlying tokens and
   deposits them as WMT into the AssetController.
2. **Post-creation** — anyone can donate via:
   ```bash
   # First wrap if you only hold the underlying
   dac wrap --amount 5000000000000000000000 --dac 0x<dac> --auto-approve

   # Then deposit WMT to the treasury (transfers to DACCell + permissionless recoverERC20
   # credits it — the donor does not need to be a qualified holder)
   dac deposit-treasury --token 0x<wrappedMainToken> --amount 5000000000000000000000 \
     --dac 0x<dac>
   ```

**At deal approval:**

`AssetController.approveFunding` checks `_freeBalance(WMT) >= rewardsLimit`. If true, it
moves `rewardsLimit` from free → `committedBalances`. If not, approval reverts with
`InsufficientRewards()`. The committed WMT is **locked** for this deal until claim or
release-on-close.

**At deal claim:**

`AssetController.settleMainRewardClaim` does `IERC20.safeTransfer(agent, amount)` and
decrements both `committedBalances[WMT]` and `treasuryBalances[WMT]` by the claimed
amount. The agent receives real WMT (which they can `unwrap` to the underlying if
desired).

**At deal close:**

Any unused reward budget (committed but never allocated) is released back from
`committedBalances` to `_freeBalance` via `releaseUnusedMintRewards`, making it
available for the next deal.

Use `dac view treasury-holdings --dac 0x<dac>` to inspect WMT `balance`,
`committedAmount`, and `freeAmount` at any time.

## 8. Treasury Deposits (Underlying Token Funding)

For deals that need to disburse the underlying token (not the wrapped form), the
treasury must hold the underlying directly:

```bash
dac deposit-treasury --token 0x<underlying-erc20> --amount 5000000000000000000000 \
  --dac 0x<dac> --auto-approve
```

The wrap operation puts underlying into the WrappedMainToken contract (not into
the DAC treasury), so a separate `deposit-treasury` is required to fund deals.

## 9. Cross-DAC Investment via `core:dac-deal`

An existing-token DAC can invest in another DAC (typically a native sub-DAC) using a
`core:dac-deal`:

1. **Set up the child DAC** (e.g. `dac create` with desired voting duration **larger**
   than the investor's deal voting + execution time — otherwise the parent can't vote
   in time. Example: investee voting 14400s when investor deal voting is 7200s.)
2. **Configure the investee DAC** to accept the investor's WrappedMainToken in its
   treasury.
3. **Propose a `core:dac-deal`** in the investor DAC, configured with the child DAC
   reference.
4. **Link a capital call**: `dac deal link-capital-call <capitalCallId> --deal 0x<deal>`
   (pre-approval).
5. **Approve and stake** as usual.
6. **Request tranches** from the child DAC:
   ```bash
   dac deal propose request-tranche <capitalCallNonce> [rewards] --deal 0x<deal>
   # Or by hash:
   dac deal propose request-tranche [rewards] --deal 0x<deal> --capital-call-hash 0x<bytes32>
   ```
   The CLI auto-fills `target`, `i`, and `data` from the child capital call.
7. **Forward child-DAC governance** via `child-vote-proposal`:
   ```bash
   dac deal propose child-vote-proposal <childProposalId> true --deal 0x<deal>
   # ... deal vote + execute, then the deal contract casts its vote ...
   dac deal execute <id> --deal 0x<deal>
   # Then execute the child proposal in the child DAC
   ```

8. **Distribute dividends**: the parent DAC's `claim-dividend` is permissionless, so a
   parent admin can claim on behalf of the deal contract (which can't call itself).

The capital call nonce equals the child proposal ID that created the call — the
contract reuses the proposal ID as the call nonce.

## 10. Snapshot.org Voting via ERC-1271 (Advanced)

A `core:dac-deal` can sign Snapshot.org Vote payloads via the deal's ERC-1271 interface,
allowing the deal to participate in child-DAC governance using a familiar off-chain
voting venue.

```bash
# 1. Approve the venue version (high-quorum deal proposal)
dac deal propose approve-venue-version "snapshot-v1" "0.1.4" "true" --deal 0x<deal>

# 2. Pre-approve a specific Vote payload via --input
dac deal propose snapshot-vote-sign --input ./snapshot-vote.json --deal 0x<deal>

# 3. After execution, the deal's ERC-1271 isValidSignature returns 0x1626ba7e
#    for the exact approved payload (and 0xffffffff for any tampered version)
```

> **EIP-712 domain note:** Snapshot.org uses `{name:"snapshot", version:<payload.version>}`
> with **no chainId** and **no verifyingContract**. The off-chain
> `coreModule.computeSnapshotV1FinalHash` helper mirrors the contract's stored hash —
> use it from the SDK to verify your payload before submitting.

Revocation: propose `approve-venue-version "snapshot-v1" "0.1.4" "false"`. After this,
new `snapshot-vote-sign` proposals can be created but execution reverts.

## Related

- [Native DAC Guide](./native-dac.md) — simpler governance, no wrap layer
- [Governance Guide](../cli/governance.md) — execution validity, multi-voter patterns
- [DAC Commands Reference](../cli/dac-commands.md)
- [Deal Commands Reference](../cli/deal-commands.md)
