# `@dac-cloud/core`

Viem-based TypeScript SDK for the DAC Cloud protocol — ABIs, types, proposal builders,
and a high-level client.

## Install

```bash
npm install @dac-cloud/core @dac-cloud/manifests viem
```

## Usage

### Signing client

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

// All write methods route through submitWrite — 50% gas buffer + receipt status check.
// A returned tx hash means the transaction was mined AND succeeded.
const { proposalId } = await core.createDacManagementProposal({
  dacCell: "0x...",
  params: buildMintAgentTokensProposal({ amount: 1n, recipient: "0x..." }),
});
```

The client exposes 54 methods covering DAC deployment, token operations, DAC and deal
governance, hybrid (oracle) governance, deal lifecycle, treasury, and legal-wrapper
messages. See [Core Client API](../../docs/sdk/core-client.md) for the full reference.

### Unsigned-tx builder (multisig / external signers)

```typescript
import { createDacTransactionBuilder } from "@dac-cloud/core";

const txBuilder = createDacTransactionBuilder({
  chainId: 31337,
  fromAddress: "0x<sender>",
  protocol,
});

const tx = txBuilder.createDacManagementProposal({ dacCell, params });
// tx is { chainId, from, to, data, value } — ready for Safe import or wallet.sendTransaction
```

See [Transaction Builder](../../docs/sdk/transaction-builder.md).

### Proposal builders

```typescript
import {
  buildMintAgentTokensProposal,
  buildStrikeOutAgentProposal,
  buildUpdateGovernanceStrategyProposal,
} from "@dac-cloud/core";

const params = buildMintAgentTokensProposal({
  amount: 100_000_000000000000000000n,
  recipient: "0x...",
});

await core.createDacManagementProposal({ dacCell: "0x...", params });
```

30+ builders cover every DAC and deal proposal type, including the nine agent-deal
types (`buildHostStakeProposal`, `buildHostCreateDealProposal`, `buildHostVoteProposal`,
`buildReturnAssetToDacProposal`, …) — see
[Core Client API → Proposal Builders](../../docs/sdk/core-client.md#proposal-builders).

### Selectors

```typescript
import {
  DAC_PROPOSAL_TYPE,
  DEAL_PROPOSAL_TYPE,
  CORE_DEAL_KIND,
  CORE_EVALUATOR_KIND,
  CORE_DEAL_PROPOSAL_TYPE,
  CORE_AGENT_DEAL_PROPOSAL_TYPE,
} from "@dac-cloud/core";

DAC_PROPOSAL_TYPE.MINT_AGENT_TOKENS;     // bytes4 selector
DEAL_PROPOSAL_TYPE.STRIKE_OUT_AGENT;
CORE_DEAL_KIND.PERMIT2_TREASURY;
CORE_DEAL_KIND.AGENT_DEAL;               // home DAC as an agent inside a host DAC
CORE_EVALUATOR_KIND.MILESTONES_EVALUATOR;
```

### ABIs and types

```typescript
import {
  dacCellAbi, dealManagerAbi, dealCellAbi, dealAbi,
  governanceOracleAbi, votingProposalAbi, hybridDacManagementProposalAbi,
  permit2TreasuryAbi, wrappedMainTokenAbi, agentTokenAbi, erc20VotesAbi, erc20Abi,
  dacFactoryAbi, assetControllerAbi, governanceSchemaAbi,
  moduleFactoryAbi, agentDealAbi,
} from "@dac-cloud/core";

import type {
  DACConfig, NativeDacConfig, ExistingTokenDacConfig,
  GovernanceStrategyConfig, VotingConfig, DealCreationConfig,
  DealParams, CapitalCall, ProposalParams,
  HybridProposalState, PROPOSAL_PHASE, ASSET_CAPABILITY,
} from "@dac-cloud/core";
```

### Module helpers

```typescript
import { coreModule } from "@dac-cloud/core";

// Encode an evaluator config from JSON:
const data = coreModule.encodeMilestoneEvaluatorConfigFromJson({
  rewardShare: "1000000000000000000",
  milestones: [...],
});

// Snapshot.org ERC-1271 hash (matches DACDeal contract storage):
const hash = coreModule.computeSnapshotV1FinalHash(payload);
```

Milestones and revenue schedules take a trailing `excludePrincipal` flag (optional in
JSON, default `false`). `decodeDealParams` / `coreModule.decodeDacDealConfig` decode the
on-chain deal terms returned by `core.getDealInitParams`.

### Error decoding

```typescript
import { formatViemError } from "@dac-cloud/core";

try {
  await core.executeDacProposal({...});
} catch (err) {
  console.error(formatViemError(err));
  // → "DealIsNotApproved()" or "AllowanceExpired()" instead of raw selector
}
```

## Auth

`@dac-cloud/core` does not perform auth itself. When using the DAC Cloud backend proxy,
obtain a SIWE JWT and pass it via `fetchOptions.headers.authorization`. The CLI's
`packages/cli/src/auth/` module is a reference implementation.

## Notable Patterns

### `submitWrite` (internal)

All mutating client methods call `submitWrite`, which:

1. Estimates gas, then writes with `gas = estimate + estimate/2` (50% buffer for
   ERC20Votes checkpoint 63/64-rule attrition), capped at the 2^24 per-transaction
   limit (`MAX_TRANSACTION_GAS`).
2. Waits for the receipt and throws if `status !== "success"`.

This means a returned tx hash is guaranteed to be a mined, successful transaction — no
need to check the receipt yourself.

### Base Builder Code attribution

Every transaction from the client, and every request from the transaction builder,
ends in DAC Cloud's [Base Builder Code](https://docs.base.org/specifications/builder-codes/overview)
(`DAC_CLOUD_BUILDER_CODE` = `bc_5gl5e8w2`) as an ERC-8021 calldata suffix. Contracts
ignore the trailing bytes. Add your own code with
`builderCodes: ["bc_yourcode", DAC_CLOUD_BUILDER_CODE]`, or pass `builderCodes: false`
to send none. `readBuilderCodes(tx.input)` decodes what a transaction carries.

### `*Detailed` variants

Methods like `createDealProposalDetailed`, `executeDealProposalDetailed` return
additional decoded event data on top of the base tx hash. Use them when you need
post-execution addresses (e.g. the deployed `dealCell` from a successful deal create).

### Deal governance factory

Core deals accept only `CoreModuleFactory.dealGovernanceFactory()` as
`DealParams.governanceFactory`. `createDealProposal` / `createDealProposalDetailed`
preflight `dealAcceptsGovernanceFactory` and throw before sending; resolve the right
value with `core.getDealGovernanceFactory({ moduleFactory })`.

### Non-`view` proposal getters

`isResolved()`, `outcome()`, `isExecutableNow()`, `isExecutionExpired()` and
`executionDeadline()` settle state lazily and are not `view`. Use
`core.getProposalResolution({ proposalAddress })`, which simulates `isResolved()` then
`outcome()` (`outcome()` reverts `NotResolved` on hybrid proposals before a voting phase
is active).

## Build

```bash
npm install
npm run build
npm run typecheck
```

## Documentation

- [SDK Overview](../../docs/sdk/overview.md)
- [Core Client API](../../docs/sdk/core-client.md)
- [Transaction Builder](../../docs/sdk/transaction-builder.md)
- [Manifests](../../docs/sdk/manifests.md)
- [Indexer Client](../../docs/sdk/indexer-client.md)
