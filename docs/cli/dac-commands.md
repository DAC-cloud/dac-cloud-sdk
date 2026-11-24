# DAC Commands Reference

All commands below are prefixed with `dac`. Examples assume you have an active session
(see [Auth & Backend](./auth-and-backend.md)) and a `config.env` file with
`DAC_PRIVATE_KEY` and `DAC_API_URL`.

## DAC Deployment

### `create`

Deploy a **native** DAC — fresh MainToken (ERC20Votes) and AgentToken.

```bash
dac create \
  --name "Acme DAC" \
  --description "Operations" \
  --symbol "ACME" \
  --max-supply 10000000000000000000000000 \
  --default-quorum 50 \
  --allocation 1000000000000000000000000 \
  --treasury-token 0x<erc20> \
  --commitment 0 \
  --auto-delegate \
  --config ./config.env --pretty-print
```

| Flag | Required | Description |
|------|----------|-------------|
| `--name` | yes | DAC display name |
| `--description` | yes | DAC description |
| `--treasury-token` | yes | Treasury ERC20 token address |
| `--commitment` | yes | Founder capital commitment to treasury (wei, 0 for none) |
| `--allocation` | yes | Initial MainToken allocation minted to founder (wei) |
| `--symbol` | no | MainToken symbol (default `DAC`, truncated to 8 chars) |
| `--max-supply` | no | MainToken `mainTokenMaxSupply` cap (wei) |
| `--default-quorum` | no | Default quorum percentage 0-100 |
| `--dividends-enabled` | no | Enable dividend capability flag |
| `--defer-birth-role` | no | Defer the founder's birth-role grant (advanced) |
| `--referral-uid` | no | Salt-derived referral attribution ID |
| `--auto-delegate` | no | Self-delegate MainToken voting power after creation |

### `create-existing-token`

Deploy an **existing-token** DAC — wraps an existing ERC20 (1:1) with `GovernanceOracle`
support for hybrid voting.

```bash
dac create-existing-token \
  --name "Wrapped DAC" --description "Operations" --symbol "WDAC" \
  --underlying-token 0x<erc20> \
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
  --governance-oracle 0x<oracle> \
  --auto-delegate --auto-approve \
  --config ./config.env --pretty-print
```

Required: `--name --description --underlying-token --treasury-seed-amount`.

Hybrid strategy params: `--quorum-percent --blocking-percent --high-quorum-percent
--voting-duration --qualification --execution-validity-duration --oracle-publish-deadline
--fallback-warmup-duration --fallback-duration --blocking-on-all-proposals
--blocking-on-high-quorum --oracle-primary-enabled --governance-oracle
--vote-retention-percent --vote-lock-duration`.

`--vote-retention-percent` (default `0`, off) is the share of a wrapped vote's weight
the voter must still hold when it votes; the vote then locks that share for
`--vote-lock-duration` seconds (see [Governance → Vote locks](./governance.md#vote-locks)).
A lock duration needs a non-zero retention. Quorum, high quorum and a non-zero blocking
percent must be at least 0.1%, and quorum must not exceed high quorum.

Every duration is in **seconds**, `--fallback-warmup-duration` included (default
`86400`, one day). It replaces the block-denominated `--fallback-warmup-blocks` of
earlier releases — nothing in governance is counted in blocks any more, so the same
configuration behaves identically on chains with different block times.

> **Existing-token quirks:**
> - Founder gets **no tokens** at creation — must `dac wrap --amount ...` to acquire voting power.
> - Treasury holds WrappedMainTokens, not underlying. Deals that need underlying funding require a separate `deposit-treasury` of the underlying token.
> - `mainTokenMaxSupply` is implicitly bounded by underlying supply — deals can't have `rewardsLimit > 0` because there's no minting headroom (reverts with `InsufficientRewards()`).

See [Existing-Token DAC Guide](../guides/existing-token-dac.md).

## Token Operations

### `delegate`

Delegate MainToken voting power.

```bash
dac delegate --delegatee 0x<address> --dac 0x<dac>
```

### `wrap` / `unwrap` (existing-token only)

```bash
dac wrap   --amount 1000000000000000000000 --dac 0x<dac> --auto-approve
dac unwrap --amount 500000000000000000000  --dac 0x<dac>
```

`--auto-approve` performs the prerequisite ERC20 approve on the underlying token before
wrapping. Without it you'll see `InsufficientAllowance`.

### `balance <token> <holder>`

Read any ERC20 balance — convenience wrapper for debugging.

```bash
dac balance 0x<erc20> 0x<holder>
```

## DAC Governance

### `propose <proposalType> [args...]`

Create a DAC governance proposal. Most types accept positional arguments **or**
`--input <jsonFile>` for complex payloads. See [Governance](./governance.md) for the
propose/vote/execute pattern, quorum auto-resolution, and the execution validity window.

#### Governance configuration (all high-quorum)

| Type | Args | Description |
|------|------|-------------|
| `update-voting-config` | `<quorum> <blocking> <highQuorum> <duration> <qualification> [execDuration]` | Native DAC voting parameters |
| `update-governance-strategy` | `--input` JSON | Full hybrid strategy (existing-token) — 14 fields. `fallbackWarmupDuration` (8th positional arg) is in seconds; `voteRetentionPercent` and `voteLockDuration` (13th and 14th, optional, default `0`) set vote retention |
| `update-deal-creation-config` | `<minAgentBalance> <minInitialAgentStake>` | Deal-creation gating |
| `update-governance-oracle` | `<oracleAddress>` | Swap governance oracle (must be a contract) |
| `update-legal-wrapper` | `--input` JSON | Legal-wrapper contract + operating-agreement IPFS hash |

#### Token management

| Type | Args | Description |
|------|------|-------------|
| `mint-agent-tokens` | `<amount> <recipient>` | Mint AgentTokens directly to an agent |
| `mint-agent-tokens-distributor` | `<amount> <distributor>` | Mint into a distributor's inventory |
| `disable-agent-distributor` | `<distributor>` | Revoke a distributor role |
| `revoke-agent-tokens` | `<amount> <agent>` | Burn AgentTokens from an agent. Reverts `NotAllowed` for controlled addresses (e.g. a DealCell) |
| `mint-main-tokens` | `<amount>` | Mint into treasury reserve (high quorum) |
| `burn-main-tokens` | `<amount>` | Burn from treasury reserve (high quorum) |

#### Treasury / dividends

| Type | Args | Description |
|------|------|-------------|
| `toggle-dividends` | `<true\|false>` | Toggle dividend capability |
| `dividend-payout` | `<token> <amount> <merkleRoot>` | Issue dividend Merkle tree. Root and amount must be non-zero; cumulative claims are capped at the payout (`DividendPayoutExceeded`) |
| `capital-call` | `<recipient> <treasuryToken> <tokenAmount> <cashAmount> <expiry>` | Issue capital call (nonce = proposalId). **High quorum.** `<expiry>` is the last second the call can be fulfilled: a unix timestamp, or `+<seconds>` from chain time (e.g. `+2592000` for 30 days). It must be in the future (`CapitalCallExpired`); fulfilment reverts the same way after it |
| `delegate-from-balance` | `<token> <delegatee> <amount>` | Delegate IVotes-compatible treasury holdings |

#### Offchain / governance hooks

| Type | Args | Description |
|------|------|-------------|
| `approve-offchain-action` | `<actionHash>` | Approve an off-chain governance action by hash |

#### Module management

| Type | Args | Description |
|------|------|-------------|
| `add-module` | `<moduleFactory>` | Attach a module factory to the DAC |
| `remove-module` | `<moduleFactory>` | Detach a module factory |
| `add-evaluator` | `<dealId> <evaluatorModule> <evaluatorConfig>` | Bolt an evaluator onto an existing deal |

#### Deal interaction (DAC-side)

| Type | Args | Description |
|------|------|-------------|
| `recover-deal` | `<dealId> <liquidator> <liquidatorStake>` | Mint StakedAgent to a liquidator for a fully-slashed deal |
| `deal-message` | `<dealId> <kind> <message>` | Send governance message to a deal |
| `challenge-deal` | `<dealId> <dealProposalId>` | Veto a deal proposal (deal must have `vetoEnabled`). Creator needs `max(qualification, 0.1%)` of votable supply; one challenge per deal proposal |
| `cast-veto-deal` | (alias) | Alias of `challenge-deal` |

#### Raw proposal type

You can pass a raw `0x<bytes4>` selector with `--input <jsonFile>` to encode an arbitrary
proposal type. JSON keys: `target`, `i` (uint256, decimal), `data` (hex).

### `vote proposal <proposalId> <support>`

```bash
dac vote proposal 1 true --dac 0x<dac>
```

`support` is `true` / `false` / `1` / `0` / `yes` / `no`.

### `execute <proposalId>`

```bash
dac execute 1 --dac 0x<dac>
```

Execute a proposal that has passed quorum and is within the execution validity window
(`[resolutionTime, resolutionTime + executionValidityDuration]`).

Executing a deal's approval proposal calls the activation hook
(`onDealActivated`) of every evaluator on the deal, with no fixed gas limit. An evaluator
without the hook, or whose hook reverts for a reason of its own, is skipped and the deal
is approved regardless; the output then lists it in `evaluatorActivationSkipped` (also
`evaluatorActivationSkipped` on the deal in `dac deal view deal`). The core revenue
evaluator has no hook (it measures from `approvedAt`), so it is always listed; the
milestone evaluator has one. A hook that ran out of gas reverts the whole approval with
`InsufficientGas`: the CLI estimates; an external signer with a fixed limit has to raise it.

> **Heads up.** If the proposal has expired, the CLI may exit with code 0 and empty
> output — verify state with `dac view proposal <id>` before assuming success.

## Hybrid Governance Phase Transitions

For existing-token DACs with a `GovernanceOracle`:

Phases follow a fixed schedule (see
[Governance → Hybrid Governance](./governance.md#hybrid-governance-existing-token-dacs)):
the three transition commands below are optional pokes that record a transition the
schedule already implies. Any vote or state read applies the same transition with the
same times.

### `proposal activate-primary <id>`

Records the start of primary voting once the oracle has published in time. Not needed
for voting: a snapshot published by the (inclusive) deadline puts the proposal in
primary voting from its publication time, for `votingDuration`.

### `proposal begin-warmup <id>`

Records the start of fallback warmup for a proposal without a timely snapshot: after
`oraclePublishDeadline` (warmup then starts **at the deadline**, whenever this is
called, and `fallbackSnapshotTime = deadline + fallbackWarmupDuration`), or at once when
the oracle is deactivated. Reverts `NotAllowed` while a timely snapshot exists, even
after the deadline. DACs without an oracle (wrapped-only) skip this — their proposals
start directly in `FallbackWarmup`.

### `proposal activate-fallback <id>`

Once `block.timestamp > fallbackSnapshotTime` (the warmup's last second), records the
start of fallback voting. The window is `fallbackDuration` from the snapshot time
regardless of when (or whether) this is called.

### `proposal trigger-fallback <id>`

Emergency fallback: the only way a proposal that is awaiting its oracle or in primary
voting leaves that path after the oracle was deactivated for the DAC. Anyone may call
it; primary votes are discarded and warmup starts at the trigger time. Deactivation by
itself moves nothing — a snapshot published in time stays binding.

### `proposal vote-merkle <id> <support> <index> <amount> <proof>`

Vote during primary phase using a Merkle proof from the oracle's published snapshot.
`<proof>` is a comma-separated list of hex hashes OR `@path/to/proof.json` referencing a
JSON file containing the proof array.

### `proposal state <id>`

Read-only — returns phase, deadlines, vote tallies, and whether executable.

For hybrid proposals `currentPhase` is the last phase **recorded** on-chain and can lag;
`effectivePhase` is where the schedule puts the proposal at `chainTime`
(`AWAITING_ORACLE_SNAPSHOT`, `PRIMARY_VOTING`, `FALLBACK_WARMUP`, `FALLBACK_VOTING`,
`VOTING_ENDED`, `RESOLVED`), with `effectivePhaseStartTime` / `effectivePhaseEndTime`,
`votingOpen`, and the full `schedule` (oracle deadline and publication time, primary and
fallback windows, `fallbackScheduleProjected`, `emergencyFallback`, vote retention).

`snapshotTime` is the recorded phase's snapshot timestamp. During `FallbackWarmup` it is
the (future) fallback snapshot and `phaseEndTime` equals it: the warmup ends at its
snapshot.
`resolvedWithoutElectorate` is `true` when the votable supply at the snapshot was zero —
such a proposal resolves as rejected.

## Oracle Management

### `oracle deploy <admin> [publisher]`

Deploy a new `GovernanceOracle` via the factory. Returns the oracle address.

### `oracle set-publisher <publisher> <allowed>`

Grant or revoke publisher role. Requires `--governance-oracle <oracle>` or DAC selector
(if the oracle is configured on the DAC).

### `oracle publish <proposalId> <snapshotTime> <merkleRoot> <totalVotingPower>`

Publish a snapshot for a specific proposal. `snapshotTime` is a timestamp and must equal
the proposal's `primarySnapshotTime` (creation timestamp − 1 s; read it from
`indexer.proposals.snapshotReference`). The Merkle tree reflects underlying balances at
the last block whose timestamp is at or below it. `merkleRoot` is a bytes32 hex.

### `oracle deactivate`

Admin/publisher action — deactivates the oracle (irreversible for that DAC). It does
not move open proposals: call `proposal trigger-fallback` on each one that is awaiting
or in primary voting (or `begin-warmup` on one without a timely snapshot).

### `oracle status`

Read-only — shows oracle active state and publisher list from the indexer.

## Treasury

### `deposit-treasury`

Deposit ERC20 tokens into the DAC treasury: transfers them to the DACCell, then calls
the permissionless `recoverERC20` (same as [`recover-erc20`](#recover-erc20)) to credit
them. The caller does not need to hold the DAC's token.

```bash
dac deposit-treasury --token 0x<erc20> --amount 5000000000000000000000 \
  --dac 0x<dac> --auto-approve
```

`--auto-approve` is accepted for symmetry but performs no approve: the command transfers
the tokens directly to the DACCell and then credits them, so no allowance is needed.

### `recover-erc20`

Credit tokens sitting on the DACCell to its treasury (`DACCell.recoverERC20`).
**Permissionless** — any address may call it. Reverts `NotEnoughBalance` when the
DACCell holds none of the token.

```bash
dac recover-erc20 --token 0x<erc20> --dac 0x<dac>
```

### `recover-treasury`

Reconcile the treasury accounting for a token (no-op if balance and accounting agree).
Holders only.

```bash
dac recover-treasury --token 0x<erc20> --dac 0x<dac>
```

### `join`

Fulfill an open capital call. Most fields auto-resolve from the indexer; you can override:

```bash
dac join --dac 0x<dac> --auto-approve
# or explicit
dac join --dac 0x<dac> --recipient 0x... --treasury-token 0x... \
  --token-amount 1000... --cash-amount 0 --nonce 3 --auto-approve
```

`--auto-approve` approves the treasury token to the DAC's **AssetController** (the contract
that pulls the cash leg via `transferFrom`), not to the DACCell. The approved spender is
echoed back as `assetController` in the output. With `--cash-amount 0` no approval is made.

Auto-selection skips calls whose `expiry` has passed (fulfilment would revert
`CapitalCallExpired`); `dac view capital-calls` shows each call's `expiry` (`0` = none,
root calls only).

### `claim-dividend <proofFile>`

Claim Merkle-tree dividends. The JSON file format:

```json
{
  "proposalId": "12",
  "index": "0",
  "receiver": "0x...",
  "amount": "1000000000000000000000",
  "proof": ["0x...", "0x..."]
}
```

`claimDividend` is **permissionless** — anyone can submit the proof, tokens go to
`receiver`. Useful for claiming on behalf of contracts that can't call themselves
(e.g., a parent DAC's deal — see [DAC investment scenario](../guides/existing-token-dac.md)).

A payout can be claimed for **365 days** after it was executed; later claims revert
`DividendClaimWindowClosed`. `dac view dividend-payouts` shows each payout's
`claimDeadline`.

### `sweep-dividend <proposalId>`

After a payout's claim window has closed, release whatever was not claimed back to the
free treasury. Permissionless and one-shot; nothing leaves the treasury.

```bash
dac sweep-dividend 12 --dac 0x<dac>
```

Before the deadline the CLI refuses with `DividendClaimWindowOpen` and the deadline.

### `locked-votes [account]`

Read-only: an account's balance, delegate, votes, its own vote lock, the lock on its
delegate, and the amount it can transfer right now.

```bash
dac locked-votes 0x<account> --dac 0x<dac>
```

See [Governance → Vote locks](./governance.md#vote-locks).

## Legal Wrapper

### `legal-message <messageFile>`

Send a legal-wrapper message via the DACCell. The caller must equal the DAC's
`legalWrapperAddress` (granted via `update-legal-wrapper` governance proposal).

```bash
dac legal-message ./msg.json --dac 0x<dac>
```

Message JSON format:

```json
{ "kind": "0x12345678", "message": "0x<hex-payload>" }
```

`kind` is a bytes4 selector; `message` is opaque bytes interpreted off-chain.

## Indexer Queries — `dac view`

Read-only commands hitting the backend GraphQL proxy.

### `view [resource] [id]`

| Resource | Description |
|----------|-------------|
| `dac` (default) | DAC details, addresses, governance params, counters |
| `dacs` | List all DACs on this chain |
| `proposal <id>` | Single proposal by composite ID |
| `dac-proposal <id>` | DAC-specific proposal view (nested phase events, oracle snapshots, merkle votes, challenged deals) |
| `proposals` | List proposals for a DAC |
| `dac-proposals` | List `DacProposal` views for a DAC |
| `deals` | List deals in this DAC |
| `capital-calls` | Capital call history, with each call's `expiry` |
| `dividend-payouts` | Dividend payouts with `claimDeadline`, claimed amount and sweep state |
| `governance-accounts` | Voting power, delegate and the latest vote lock (`lockedVotesAmount` / `lockedVotesUntil`) per account |
| `vote-locks` | `VotesLocked` history of the DAC's governance token |
| `treasury-holdings` | Per-token treasury balances |
| `treasury-movements` | Treasury deposit/withdrawal history |
| `treasury-delegations` | Voting power delegations from treasury holdings |
| `governance-oracles` | Oracle state + publisher list |
| `wrapper-actions` | Wrap/unwrap activity log |
| `legal-wrapper-messages` | Legal-wrapper message log |
| `legal-wrapper-state` | Current legal-wrapper state (operatingAgreementIpfs, registeredAgent) |
| `account <address>` | Single account: holdings, agents, governance accounts, positions |

```bash
dac view dac --dac 0x<dac>
dac view proposals --dac 0x<dac> --query-limit 50
dac view account 0x<wallet>
```

Pagination: `--limit` / `--offset` (or `--query-limit` / `--query-offset`). Defaults to
25 items per page.

## Related

- [Deal Commands](./deal-commands.md)
- [Governance Guide](./governance.md)
- [Auth & Backend](./auth-and-backend.md)
- [Existing-Token DAC Guide](../guides/existing-token-dac.md)
