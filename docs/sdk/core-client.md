# Core Client API

`DacCoreClient` is the signing client for DAC Cloud contracts — viem-based, returns
transaction hashes for writes, decoded data for `*Detailed` variants, plain values for
reads.

## Creating a Client

```typescript
import { createDacCoreClient, accountFromPrivateKey } from "@dac-cloud/core";
import { fetchManifest } from "@dac-cloud/manifests";
import { defineChain } from "viem";

const account = accountFromPrivateKey("0x...");
const protocol = await fetchManifest(31337, "https://api.dac.cloud");

const chain = defineChain({
  id: 31337,
  name: "dac-31337",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://api.dac.cloud/rpc/31337"] } },
});

const core = createDacCoreClient({
  chain,
  rpcUrl: "https://api.dac.cloud/rpc/31337",
  account,
  protocol,
  fetchOptions: { headers: { authorization: `Bearer ${jwt}` } },
});
```

`fetchOptions` is forwarded to viem's HTTP transport — use it to inject the SIWE JWT
required by the backend proxy.

Other options: `pollingIntervalMs` (how often a sent transaction's receipt is polled
for; default `1000`) and `builderCodes` (see below).

## Transaction Attribution (Base Builder Code)

Every transaction the client sends carries DAC Cloud's
[Base Builder Code](https://docs.base.org/specifications/builder-codes/overview),
`bc_5gl5e8w2` (exported as `DAC_CLOUD_BUILDER_CODE`), as an
ERC-8021 data suffix at the very end of its calldata:

```
<calldata> ∥ "bc_5gl5e8w2" (ASCII) ∥ 0x0b (length) ∥ 0x00 (schema) ∥ 0x80218021802180218021802180218021
```

Base uses the suffix to attribute onchain activity to the app that produced it.
Contracts ignore the extra 29 bytes, so a call does exactly what it did before; it costs
a few hundred gas, and gas is estimated with the suffix in place. With an ERC-6551
executor the suffix sits on the transaction's own calldata — the outer `execute(...)` —
not on the call it carries. The suffix is sent on every chain; only Base reads it.

An app built on the SDK can attribute itself as well, or opt out:

```ts
import { createDacCoreClient, DAC_CLOUD_BUILDER_CODE } from "@dac-cloud/core";

createDacCoreClient({ ...options, builderCodes: ["bc_yourcode", DAC_CLOUD_BUILDER_CODE] });
createDacCoreClient({ ...options, builderCodes: false });   // no suffix
```

Helpers: `builderCodeDataSuffix(codes?)` returns the suffix hex,
`appendDataSuffix(data, suffix)` appends it, and `readBuilderCodes(data)` decodes the
codes from a transaction's `input` (or a user operation's `callData`) — empty when
there is no suffix. To check a sent transaction, look at the last 16 bytes of its input
data on a block explorer (the repeating `8021` marker), or run
`readBuilderCodes(tx.input)`.

## Acting Through an ERC-6551 Account

```ts
const core = createDacCoreClient({
  chain, rpcUrl, protocol,
  account: ownerAccount,                              // signs
  executor: {kind: "erc6551", account: tbaAddress},  // msg.sender for the protocol
});
core.actor; // tbaAddress
```

Every write then goes through `account.execute(to, 0, calldata, CALL)`; receipt decoding
is unchanged because inner events keep their emitting contract's address. The same
`executor` option exists on `createDacTransactionBuilder`. Helpers:
`computeErc6551AccountAddress`, `getErc6551AccountInfo`, `isErc6551ValidSigner`,
`computeErc6551Account`, `createErc6551Account` (sent directly by the signer).
See [NFT Agents](../guides/nft-agents.md).

## The `submitWrite` Contract

All mutating methods route through an internal `submitWrite` helper that:

1. Calls `estimateContractGas`, then `writeContract` with `gas = estimate + estimate/2`
   (50% buffer). This buffer absorbs ERC20Votes checkpoint variance — the OpenZeppelin
   63/64-rule attrition during voting checkpoints can otherwise cause out-of-gas. The
   buffered limit is capped at 2^24 (`MAX_TRANSACTION_GAS`, Base's per-transaction cap),
   so a heavy evaluation that closes a deal still goes out.
2. Waits for the receipt and **throws if `status !== "success"`** — viem's `writeContract`
   returns a hash even on revert, so this is the only way to guarantee success.

Therefore: a tx hash returned by any `DacCoreClient` method is the hash of a **mined,
successful** transaction. You don't need to manually check the receipt.

The estimate also covers the gas floors of isolated kernel hooks. An evaluation that
closes a deal, a capital return (per funding token) and a vote or state read on a hybrid
proposal still awaiting its oracle each guarantee their hook a stipend and revert
`InsufficientGas` below it, so the estimator settles above the floor. If you send these
calls yourself with a fixed limit, use at least 8,000,000 for `evaluateDeal`
(`EVALUATION_GAS_LIMIT`: a close needs 5M left for its hook) and 3,000,000 for
`forceReturnCapital` (`HOOKED_CALL_GAS_LIMIT`); unused gas is refunded. A deal approval
runs each evaluator's activation hook with no fixed limit and reverts `InsufficientGas`
if a hook ran out of gas, so estimate it too.

Gas estimation simulates against the **latest block**. Proposals read votes at the
second before their creation, so on a chain that mines only when a transaction arrives
(anvil automine) a proposal sent right after a delegate, wrap or stake fails estimation
with `NoVotingPower` / `InsufficientBalance` until a later-stamped block exists: mine one
(`evm_increaseTime 1` + `evm_mine`). Live chains produce that block on their own.

## Deal Rewards by DAC Mode

Both DAC modes share the same `createDealProposal` / `createDealManagementProposal` /
`claimMainToken` surface, but rewards flow through different mechanisms internally:

- **Native DAC** — `rewardsLimit` is a budget bounded by `mainTokenMaxSupply` headroom.
  At deal approval, `_mainTokenObligations` is incremented (pure accounting; no tokens
  move). At claim, `MainToken.mint(agent, amount)` mints fresh tokens.

- **Existing-Token DAC** — `rewardsLimit` is bounded by `_freeBalance(WrappedMainToken)`
  in the AssetController. At deal approval, `committedBalances[WMT] += rewardsLimit`
  **locks real WMT** that must already be in the treasury. At claim,
  `IERC20.safeTransfer(agent, amount)` transfers WMT from the controller and
  decrements `committedBalances[WMT]` and `treasuryBalances[WMT]`. Insufficient free
  balance reverts with `InsufficientRewards()` at approval time.

To pre-fund WMT in an existing-token DAC's treasury, use `--treasury-seed-amount` at
DAC creation (`deployExistingTokenDac`) or call `depositTreasury` with the WMT address
later. See the [Existing-Token DAC Guide](../guides/existing-token-dac.md#7-deal-reward-funding-wrappedmaintoken).

## Method Reference

The client exposes 54 methods grouped below.

### DAC Deployment

| Method | Description |
|--------|-------------|
| `deployDac({ config, salt? })` | Deploy a native DAC. Returns `DeployDacResult` (txHash, dacCell, mainToken, agentToken, dealManager, assetController) |
| `deployExistingTokenDac({ config, salt? })` | Deploy an existing-token DAC. Returns wrappedMainToken in addition to the above |
| `deployGovernanceOracle({ admin, publisher?, salt? })` | Deploy a GovernanceOracle |

### Token Operations

| Method | Description |
|--------|-------------|
| `wrapMainToken({ wrappedToken, amount })` | Wrap underlying tokens to WrappedMainToken |
| `wrapMainTokenTo({ wrappedToken, recipient, amount })` | Wrap to a specific recipient |
| `unwrapMainToken({ wrappedToken, amount })` | Unwrap back to underlying |
| `unwrapMainTokenTo({ wrappedToken, recipient, amount })` | Unwrap to a specific recipient |
| `delegateVotes({ token, delegatee })` | Delegate voting power for any ERC20Votes token |
| `approveErc20({ token, spender, amount })` | ERC20 approve |
| `transferErc20({ token, to, amount })` | ERC20 transfer |
| `getErc20Allowance({ token, owner, spender })` | Read allowance |
| `getErc20Balance({ token, owner })` | Read balance |
| `getChainTime()` | Timestamp of the latest block — the clock on-chain deadline checks run against |
| `getVotes({ token, account })` / `getPastVotes({ token, account, timepoint })` | Current votes, and votes at a past timestamp |
| `getLockedVotes({ token, account })` | `lockedVotes(account)` on MainToken / WrappedMainToken: `{amount, until}`, amount zero once expired |
| `getVoteLockStatus({ token, account })` | Balance, delegate, votes, own lock, the delegate's lock and the `transferable` amount (`min(balance, votes(delegate) − locked(delegate))`) |

### DAC Governance

| Method | Description |
|--------|-------------|
| `createDacManagementProposal({ dacCell, params })` | Create DAC proposal. Returns `{txHash, proposalId, proposalAddress}` |
| `voteProposal({ proposalAddress, support })` | Vote on any proposal (DAC or deal) |
| `executeDacProposal({ dacCell, proposalId })` | Execute a passed DAC proposal |
| `executeDacProposalDetailed({ dacCell, proposalId })` | Same + `{evaluatorActivationSkipped}`: evaluators a deal approval skipped (`EvaluatorActivationSkipped`; no hook, as for the revenue evaluator, or a hook that reverted) |
| `getProposalResolution({ proposalAddress })` | Simulates `isResolved()` then `outcome()`. Returns `{resolved, outcome?}` — `outcome` is undefined while unresolved |
| `checkProposalQualification({ votesToken, assetController, creator, qualification })` | Proposal-creation qualification as the contracts measure it: creator votes and votable supply at the second before the latest block. Returns `{qualified, reason?, snapshot, pastVotes, currentVotes, votableSupply, required}` |
| `getPastVotableSupply({ assetController, timepoint })` | `IAssetController.getPastVotableSupply`: a proposal's quorum base |

> The proposal getters `isResolved()`, `outcome()`, `isExecutableNow()`,
> `isExecutionExpired()` and `executionDeadline()` are **not `view`** — they lazily
> settle phase and resolution. Read them with `simulateContract` (as
> `getProposalResolution` does), not `readContract`. On hybrid proposals `outcome()`
> reverts `NotResolved` before a voting phase is active.

```typescript
import { DAC_PROPOSAL_TYPE, buildMintAgentTokensProposal } from "@dac-cloud/core";

const params = buildMintAgentTokensProposal({
  amount: 100_000_000000000000000000n,
  recipient: "0x...",
});

const { proposalId } = await core.createDacManagementProposal({
  dacCell: "0x...",
  params,
});
```

### Hybrid Governance

For existing-token DACs with a GovernanceOracle.

| Method | Description |
|--------|-------------|
| `setGovernanceOraclePublisher({ oracle, publisher, allowed })` | Grant/revoke publisher role |
| `deactivateGovernanceOracle(oracle)` | Deactivate the oracle (admin/publisher) |
| `publishGovernanceOracleSnapshot({ governanceOracle, dac, proposalId, snapshotTime, merkleRoot, totalUnderlyingVotingPower })` | Publish Merkle snapshot; `snapshotTime` must equal the proposal's `primarySnapshotTime` |
| `activateHybridPrimaryVoting(proposalAddress)` | Optional: records the start of primary voting once a timely snapshot exists |
| `beginHybridFallbackWarmup(proposalAddress)` | Optional after the deadline: records the start of warmup. Reverts `NotAllowed` while a timely snapshot exists |
| `triggerHybridEmergencyFallback(proposalAddress)` | Takes an awaiting / primary-voting proposal to a fresh warmup once the oracle is inactive; discards primary votes |
| `activateHybridFallbackVoting(proposalAddress)` | Optional: records the start of fallback voting after the snapshot |
| `voteMerkle({ proposalAddress, support, index, amount, proof })` | Vote with Merkle proof |
| `checkWrappedVoteRetention({ proposalAddress, voter })` | Wrapped vote under retention: `{ok, reason?, determined, weight, retained, currentVotes, voteRetentionPercent, voteLockDuration}`. `ok: false` means the vote would revert `VotesLocked` |

Every governance timepoint is a timestamp and every duration is in seconds. Hybrid
phases follow a fixed schedule: primary voting runs `duration` from the oracle
snapshot's `publishedAt` (a snapshot published by the inclusive deadline is always
honoured, with no activation call); otherwise warmup starts at the deadline (at creation
in wrapped-only mode), `fallbackSnapshotTime = warmupStart + fallbackWarmupDuration`,
and fallback voting runs `fallbackDuration` from the snapshot. Transitions are applied
lazily by whichever transaction touches the proposal next, but the times they stamp do
not depend on that transaction — so the on-chain `phase()` can lag. Derive the effective
phase from the schedule: `deriveHybridPhase(proposal, now)` in `@dac-cloud/indexer`
does it from the indexer's schedule fields.

`primarySnapshotTime` is the creation timestamp minus one second; the oracle's Merkle
tree must reflect underlying balances at the last block whose timestamp is at or below
it. All vote tokens (`MainToken`, `StakedAgent`, `WrappedMainToken`) run ERC-6372
`mode=timestamp` clocks, so `getPastVotes` / `getPastTotalSupply` (in `erc20VotesAbi`)
take timestamps.

`GovernanceStrategyConfig` has 14 fields: the last two, `voteRetentionPercent` and
`voteLockDuration`, configure vote retention for wrapped votes (zero = off; native DACs
return and require zero). Every encoding of the struct grew by two words.

### Deal Lifecycle

| Method | Description |
|--------|-------------|
| `createDealProposal({ dealManager, params })` | Create a deal (returns `{txHash, proposalId}`). Preflights `dealAcceptsGovernanceFactory` and throws a descriptive `GovernanceFactoryNotAccepted` error before sending |
| `createDealProposalDetailed({ dealManager, params })` | Same but also returns deal addresses post-execution |
| `getDealGovernanceFactory({ moduleFactory })` | `CoreModuleFactory.dealGovernanceFactory()` — the only `governanceFactory` core deals accept. `undefined` if the module does not expose it |
| `dealAcceptsGovernanceFactory({ moduleFactory, dealKind, governanceFactory })` | `IModuleFactory.dealAcceptsGovernanceFactory`. `undefined` if the module predates the check |
| `getDealInitParams({ dealManager, dealCell })` | Full `DealParams` the deal was created with, decoded from `DealManager.state(dealCell).initParams` |
| `getControlledAddressBudget({ dealManager, dealCell })` | Module-controlled addresses of a deal against the kernel cap: `{used, max, remaining}` |
| `getAgentDealHost({ dealAddress })` | For a `core:agent-deal`: `{hostDac, hostAgentToken, hostMainToken}` |
| `inviteAgentToDeal({ dealCell, invitee, grantInviteRight? })` | Whitelist an agent (pre-approval) |
| `stakeAgentToDeal({ agentToken, dealCell, amount })` | Stake AgentTokens (pre-approval). Throws `ZeroStake` client-side for a zero amount |
| `getDealCellStatus({ dealCell })` | `{stakeToken, approved, closed, approvedAt, holdersCount, approveDeadline, evaluationDeadline, dealDeadline}`. `holdersCount` is capped at 100 by the kernel (`GOVERNANCE_LIMITS.MAX_DEAL_HOLDERS`) |
| `unstakeFromDeal({ dealCell })` | Unstake from a closed deal |
| `claimMainToken({ dealCell, evaluatorId })` | Claim agent's MainToken rewards (native: minted; existing-token: transferred from treasury WMT) |
| `claimDealRewardPool({ dealCell, evaluatorId })` | Claim deal's collective reward pool |
| `evaluateDeal({ dealManager, dealId, evaluatorId })` | Trigger evaluation |
| `evaluateDealDetailed(...)` | Same + `{closeHookFailed, returned, failedTokens}` decoded from the receipt |
| `checkEvaluationAccess({ dealCell, caller, mainToken, agentToken })` | Evaluation gating: until `evaluationDeadline` only a staker of the deal (`NotAllowed`), after it also holders of main token or idle agent token (`NotAuthorized`). Returns `{allowed, reason?, isStaker, evaluationDeadline, chainTime}` |
| `forceReturnCapital({ dealManager, dealId })` | Force-return capital after deadline |
| `forceReturnCapitalDetailed(...)` | Same + per-token outcome `{returned: [{token, amount}], failedTokens}` (`CapitalReturned` / `CapitalReturnFailed`) |
| `returnChildEquity({ dealAddress })` | `core:dac-deal`, permissionless once closed: pushes home child equity a vote lock held back at close |
| `setRootCapitalCallID({ dealAddress, capitalCallId })` | Link a `core:dac-deal` to child capital call |
| `recoverProfits({ dealAddress, token })` | Sweep non-funding tokens into deal accounting |

### Deal Governance

| Method | Description |
|--------|-------------|
| `createDealManagementProposal({ dealAddress, params })` | Create deal proposal (uses Deal contract, not DealCell) |
| `executeDealProposal({ dealAddress, proposalId })` | Execute a passed deal proposal |
| `executeDealProposalDetailed({ dealAddress, proposalId })` | Same + decoded event data (`dacProposalId`, `trancheId`, `childProposalId`, `childVoteProposalId`, and for agent-deals `hostDealCell`, `hostDealId`, `hostProposalId`) |
| `getDealVotingConfig({ dealAddress })` | The deal's `VotingConfig` (e.g. to validate a Permit2 `expiration` against `duration`) |

### Treasury

| Method | Description |
|--------|-------------|
| `depositTreasury({ dacCell, token, amount })` | Transfer + recover treasury accounting |
| `recoverTreasury({ dacCell, token })` | Recover treasury accounting (no transfer) |
| `recoverErc20({ dacCell, token })` | Permissionless `DACCell.recoverERC20` — credits tokens sitting on the DACCell to its treasury |
| `fulfillCapitalCall({ dacCell, call })` | Fulfill an open capital call. Reverts `CapitalCallExpired` after the call's expiry |
| `getCapitalCallExpiry({ assetController, callHash })` | Last second the call can be fulfilled; `0` = no expiry (root calls only) |
| `claimDividend({ dacCell, proposalId, index, receiver, amount, proof })` | Permissionless dividend claim, for 365 days after the payout was executed |
| `getDividendClaimDeadline({ assetController, proposalId })` | Last second a payout can be claimed |
| `sweepDividend({ dacCell, proposalId })` | Permissionless after the claim window: frees the unclaimed remainder. Returns `{txHash, token, amount}` |
| `getTreasuryBalances({ assetController, token })` | `{treasury, committed, free}` on either asset controller |

### Permit2 Treasury (deal-side)

| Method | Description |
|--------|-------------|
| `executeAgentSpend({ dealAddress, token, destination, amount })` | Execute pre-approved agent spend |
| `executeReceivePermit2({ dealAddress, token, source, amount })` | Pull funds via Permit2 (caller must hold `assign-claimer` role) |

### Legal Wrapper

| Method | Description |
|--------|-------------|
| `sendDacLegalWrapperMessage({ dacCell, kind, message })` | Send legal message via DACCell |
| `sendDealLegalWrapperMessage({ dealManager, dealId, kind, message })` | Send legal message via DealManager |

## Exposed Properties

- `core.walletClient` — viem `WalletClient` (for advanced/direct calls)
- `core.protocol` — the `ProtocolManifest` the client was initialized with

## Proposal Builders

`@dac-cloud/core` exports 30+ builder functions that produce `ProposalParams` ready for
`createDacManagementProposal` / `createDealManagementProposal`. Example categories:

**DAC-scoped:** `buildMintAgentTokensProposal`, `buildMintAgentTokensDistributorProposal`,
`buildDisableAgentDistributorProposal`, `buildRevokeAgentTokensProposal`,
`buildMintMainTokensReserveProposal`, `buildBurnMainTokensReserveProposal`,
`buildCapitalCallProposal`, `buildDelegateVoteRightsProposal`,
`buildUpdateDacVotingConfigProposal`, `buildUpdateGovernanceStrategyProposal`,
`buildUpdateDealCreationConfigProposal`, `buildUpdateGovernanceOracleProposal`,
`buildChallengeDealProposal`.

**Deal-scoped:** `buildUpdateDealVotingConfigProposal`, `buildStrikeOutAgentProposal`,
`buildEnableDealChallengeRightProposal`.

`buildCapitalCallProposal(recipient, treasuryToken, tokenAmount, cashAmount, expiry,
{now?})` takes the call's `expiry` (last second it can be fulfilled) as a fifth
argument and, given `now` (chain time), rejects an expiry that is not in the future.

The voting-config builders (`buildUpdateDacVotingConfigProposal`,
`buildUpdateDealVotingConfigProposal`, `buildUpdateGovernanceStrategyProposal`) and
`encodeExistingTokenConfig` / `deployDac` validate against the contracts' bounds and
throw `InvalidVotingConfig: …` naming the field. The same checks are exported as
`validateVotingConfig`, `validateGovernanceStrategyConfig`,
`validateNativeDefaultQuorum`, with the limits in `GOVERNANCE_LIMITS`.

**Treasury / module:** `buildTreasuryDirectSpendProposal`,
`buildTreasuryPermit2SpendProposal`, `buildTreasuryReturnCapitalProposal`,
`buildTreasuryApproveAgentSpendProposal`, `buildTreasuryAssignClaimerProposal`,
`buildTreasuryRevokeAgentProposal`, `buildTreasuryDelegateVoteRightsProposal`.

**Child-DAC / Snapshot.org venue:** `buildChildDacCreateProposalProposal`,
`buildChildDacVoteProposalProposal`, `buildChildDacReturnProfitsProposal`,
`buildChildDacReinvestProfitsProposal`, `buildApproveVotingVenueVersionProposal`,
`buildExternalVoteSignProposal`, `buildSnapshotV1VoteSignProposal`,
`encodeSnapshotV1Payload`.

**Agent-deal (home DAC acting inside a host DAC):** `buildHostStakeProposal`,
`buildHostApproveStakeProposal`, `buildHostCreateDealProposal`,
`buildHostCreateProposalProposal`, `buildHostVoteProposal`,
`buildHostClaimRewardProposal`, `buildHostUnstakeProposal`, `buildHostInviteProposal`,
`buildReturnAssetToDacProposal`. `hostDealCell` arguments are always the host deal's
**DealCell** address. `buildHostCreateDealProposal(hostDealParams)` takes a full
`DealParams`; `proposer` is overwritten on-chain with the agent-deal address.

`buildTreasuryPermit2SpendProposal` does not validate `expiration`: the contract reverts
`PermitExpirationTooShort` unless `expiration > chain time + deal voting duration`
(check with `getChainTime` + `getDealVotingConfig`).

Each builder accepts strongly-typed args and returns:

```typescript
interface ProposalParams {
  typ: `0x${string}`;    // bytes4 selector
  target: `0x${string}`; // typed address target
  i: bigint;             // numeric parameter (e.g. amount)
  data: `0x${string}`;   // ABI-encoded payload
}
```

## Selectors

```typescript
import {
  DAC_PROPOSAL_TYPE,
  DEAL_PROPOSAL_TYPE,
  CORE_DEAL_KIND,
  CORE_EVALUATOR_KIND,
  CORE_DEAL_PROPOSAL_TYPE,
  CORE_AGENT_DEAL_PROPOSAL_TYPE,
} from "@dac-cloud/core";

DAC_PROPOSAL_TYPE.MINT_AGENT_TOKENS;           // bytes4 selector
DEAL_PROPOSAL_TYPE.STRIKE_OUT_AGENT;
CORE_DEAL_KIND.PERMIT2_TREASURY;               // createPermit2TreasuryDeal selector
CORE_DEAL_KIND.AGENT_DEAL;                     // createAgentDeal selector
CORE_EVALUATOR_KIND.MILESTONES_EVALUATOR;
CORE_DEAL_PROPOSAL_TYPE.APPROVE_AGENT_SPEND;
CORE_AGENT_DEAL_PROPOSAL_TYPE.HOST_STAKE;      // the nine agent-deal types
```

All selectors are `0x<bytes4>` strings derived from `viem.toFunctionSelector(signature)`.

## Module Helpers (`coreModule` Namespace)

```typescript
import { coreModule } from "@dac-cloud/core";

// Parse/encode JSON evaluator configs:
const encoded = coreModule.encodeMilestoneEvaluatorConfigFromJson(jsonObject);

// Snapshot.org ERC-1271 hash mirror (matches DACDeal contract storage):
const hash = coreModule.computeSnapshotV1FinalHash(snapshotV1Payload);
```

Available encoders / parsers:
- `parseDacDealConfig`, `parseMilestoneEvaluatorConfig`, `parseRevenueEvaluatorConfig`
- `encodeDacDealConfigFromJson`, `encodePermit2TreasuryDealConfigFromJson`
- `encodeMilestoneEvaluatorConfigFromJson`, `encodeRevenueEvaluatorConfigFromJson`
- `buildMilestoneEvaluatorConfig`, `buildRevenueEvaluatorConfig`
- `encodeAgentDealConfigFromJson` (agent-deals take no config — returns `0x`)
- `decodeDacDealConfig(dealConfig, { spawnsChild })` — decodes a `core:dac-deal`'s
  `dealConfig`; with `spawnsChild` (zero `dealTarget`) also the inner
  `{dacFactory, deployer, salt, config}` under `spawn`

`Milestone` and `RevenueSchedule` carry a trailing `excludePrincipal: boolean` (count only
returns above the invested capital). It is required on the typed structs; the JSON
parsers default it to `false`.

Top-level `DealParams` helpers: `encodeDealParams(params)`, `decodeDealParams(data)`
(decodes `DealManager.state(dealCell).initParams` / the `DealInitialized` event) and
`DEAL_PARAMS_ABI_COMPONENTS`. ABIs for these surfaces: `moduleFactoryAbi`,
`agentDealAbi`.

Types: `DACDealConfig`, `TreasurySpendAllowance`, `Milestone`,
`MilestoneEvaluatorConfig`, `RevenueSchedule`, `RevenueEvaluatorConfig`,
`SnapshotV1Payload`.

## Errors

`formatViemError(error)` decodes custom-error selectors against the union of
`dacErrorSignatures`, `commonOZErrorSignatures`, and `commonErrorSignatures`. Use this
to convert opaque revert data into readable messages.

```typescript
import { formatViemError } from "@dac-cloud/core";

try {
  await core.executeDacProposal({ dacCell, proposalId: 1n });
} catch (err) {
  console.error(formatViemError(err));
  // → "DealIsNotApproved()" instead of "0x4f6b1b39..."
}
```

`dacErrorSignatures` covers the kernel errors, including `GovernanceFactoryNotAccepted`,
`ControlledAddressLimitReached`, `ControlledAddressNotContract`,
`ControlledAddressHasVotingPower`, `DividendPayoutExceeded`, `PermitExpirationTooShort`,
and the errors of the November 2026 hardening round: `VotingNotStarted`, `VotesLocked`,
`CapitalCallExpired`, `ZeroStake`, `HoldersLimitReached`, `DividendClaimWindowClosed`,
`DividendClaimWindowOpen`, `InsufficientGas`. For those eight `formatViemError` appends a
one-line remedy from `DAC_ERROR_HINTS` (e.g. `VotingNotStarted() — Voting opens the
second after the proposal is created…`). A vote in a proposal's creation second used to
surface as the token's `ERC5805FutureLookup`; it is `VotingNotStarted` now.

## Utilities

```typescript
import { deploymentSalt, randomSalt, referralUidToSalt, percentToScale } from "@dac-cloud/core";

const salt = referralUidToSalt("campaign-42");   // deterministic
const random = randomSalt();                      // CSPRNG bytes32
// DAC addresses depend on the deployer: the factory deploys under
// keccak256(abi.encode(deployer, salt)). Feed this, not the raw salt, to
// DACDeployment.predictDACAddress. DACDeployed.salt is still the raw salt.
const create2Salt = deploymentSalt(deployerAddress, salt);
const fifty = percentToScale(50);                 // 500000000000000000n (50% as 1e18)
```

## Related

- [SDK Overview](./overview.md)
- [Indexer Client API](./indexer-client.md)
- [Transaction Builder](./transaction-builder.md) — unsigned-tx variant for multisig
- [Manifests](./manifests.md)
- [Deal Lifecycle Guide](../guides/deal-lifecycle.md)
