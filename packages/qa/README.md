# `@dac-cloud/qa`

End-to-end QA harness for the DAC Cloud protocol. Spawns the `dac` CLI process per
step against a local Hardhat chain, Envio indexer, and DAC Cloud backend — covering
the full SDK + CLI + backend integration surface.

**Private package** — not published. Used internally to gate releases.

## Running

```bash
npm install
npm run build

node packages/qa/dist/index.js --config ./config.env
# or via the bin shim:
npx dac-qa --config ./config.env
```

On the local chain the runner installs its own mintable mock ERC-20s (`sUSD`, 6 decimals,
and `uWDAC`, 18 decimals) at fixed addresses with `anvil_setCode` before the first
scenario — see `fixtures/erc20/README.md` — so a fresh anvil needs no token setup.
`DAC_TREASURY_TOKEN` / `DAC_SECONDARY_TOKEN` in the repo-root `.env` override those
defaults and are required on a testnet. The secondary token enables the
`recover-profits` step of `deal-governance-toggles`.

### Filtering

```bash
# By scenario name (substring match)
node packages/qa/dist/index.js --filter deal-strike-out

# By tag (any tag matches)
node packages/qa/dist/index.js --tags evaluation
node packages/qa/dist/index.js --tags deal,treasury
```

### Agent reviewer

Set `ANTHROPIC_API_KEY` to enable Claude-based step review. Each scenario step (CLI
input/output, indexer snapshots, assertion results) is sent to Claude for an independent
consistency check.

```bash
ANTHROPIC_API_KEY=sk-... node packages/qa/dist/index.js
```

## Scenarios (37)

### DAC Lifecycle

| Scenario | Tags | Description |
|----------|------|-------------|
| `existing-token-dac-lifecycle` | dac, existing-token, hybrid | Create, wrap, propose / vote / execute, unwrap (self + to third party), third-party `wrapTo` delegation, `recover-erc20` |
| `dac-agent-distributor` | dac, agent-tokens, distributor | Approve distributor, mint inventory, disable, direct mint comparison |
| `dac-burn-main-tokens` | dac, governance, mint, burn | Mint MainTokens to treasury, burn from treasury, verify balances |
| `dac-capital-call-cash` | dac, capital-call, join, regression | Cash-bearing capital call to an EOA, fulfilled via `dac join --auto-approve`; asserts the approval targets the AssetController and is consumed exactly |
| `legal-wrapper` | dac, legal-wrapper, governance | Set legal-wrapper, verify role on login, send legal messages |

### Deal Evaluation

| Scenario | Tags | Description |
|----------|------|-------------|
| `deal-single-agent` | deal, single-agent, slash | Full slash (100%) at 0 progress, auto-close, DAC recovery |
| `deal-eval-full-reward` | deal, full-reward, claim | 100% progress → full reward → claim |
| `deal-eval-partial-reward` | deal, partial-reward | Partial progress, reward + penalty split |
| `deal-eval-slash` | deal, slash, multi-agent | Two agents, 0% progress, full slash, two liquidators |
| `deal-eval-extension` | deal, extension | Milestone with extension configured, deadline extended once |
| `deal-multi-milestone` | deal, multi-milestone, multi-agent | Three agents, two milestones, sequential eval, proportional claims |
| `revenue-evaluator` | deal, revenue-evaluator | Revenue-based eval with 4 cycles, multi-tranche; approval reports `evaluatorActivationSkipped` (the revenue evaluator has no activation hook) and the deal is approved regardless |

### Deal Governance

| Scenario | Tags | Description |
|----------|------|-------------|
| `deal-veto` | deal, veto, challenge | Full DAC challenge state machine: 4 paths (challenge during voting, after resolve, lapsed, executed) with quorum-isolated reverts |
| `deal-strike-out` | deal, strike-out, multi-agent | Strike out agent (released, not slashed) via deal governance |
| `deal-approve-expired` | deal, approve-expired | Deal approval past deadline, create replacement |
| `deal-active-staking` | deal, active-staking, multi-agent | Post-approval add-stake flow + executionValidityDuration |

### Deal Treasury

| Scenario | Tags | Description |
|----------|------|-------------|
| `treasury-deal-agent` | deal, treasury, agent-spend | Direct-spend, agent spend rights, return-capital, revoke-agent |
| `deal-reward-pool` | deal, reward-pool | 30% pool allocation math, agent claim + pool claim with receipt verification |
| `permit2-treasury-flow` | deal, permit2, treasury | Permit2 two-layer approval + spend |
| `deal-force-return` | deal, force-return | Force return capital after deadline |
| `deal-unstake-after-close` | deal, unstake, multi-deal | Close deal, both agents unstake, two deals in one DAC |
| `deal-multi-deal-native-rewards` | deal, multi-deal, native | Multiple deals, native DAC rewards accumulate correctly |
| `deal-multi-deal-wrapped-rewards` | deal, multi-deal, wrapped | Multiple deals on existing-token DAC, rewards drawn from treasury-seeded WMT, claim flow |

### Cross-DAC Investment

| Scenario | Tags | Description |
|----------|------|-------------|
| `dac-investment` | dac-deal, investment, dividends | Existing-token DAC invests in native DAC, two tranches, child-vote, dividends |
| `dac-deal-snapshot-vote` | dac-deal, snapshot, erc-1271 | Snapshot.org venue approval, vote sign, ERC-1271 verification |

### Cross-DAC Agency

| Scenario | Tags | Description |
|----------|------|-------------|
| `agent-deal-host-governance` | deal, agent-deal, cross-dac, governance | AgentDeal originates a host deal, stakes, invites, proposes and votes inside the host DAC |
| `agent-deal-host-rewards` | deal, agent-deal, cross-dac, rewards | AgentDeal joins an approved host deal via approve-stake, claims host rewards, returns them home, unstakes |

### Governance Edge Paths

| Scenario | Tags | Description |
|----------|------|-------------|
| `hybrid-fallback-paths` | dac, existing-token, hybrid, oracle, fallback | Oracle outage handling: `begin-warmup`, `activate-fallback`, `oracle set-publisher` / `deactivate`, `trigger-fallback`, phase state fields |
| `deal-governance-toggles` | deal, dac, governance, whitelist, veto, revoke, recovery | `toggle-whitelist`, `enable-veto-right`, `revoke-agent-tokens` (+ controlled-address refusal), `recover-treasury`, `recover-profits` |
| `governance-hardening` | dac, deal, governance, hardening, vote-lock, capital-call, evaluation | Nov 2026 hardening rules: `VotingNotStarted` in the creation second, creator vote lock (`locked-votes`, blocked re-delegation, indexed lock, expiry), capital-call expiry + high quorum (`join` hides and reverts an expired call), evaluation gating (`NotAllowed` / `NotAuthorized`), closing evaluation needs the 5M close-hook stipend (3M reverts `InsufficientGas`, `EVALUATION_GAS_LIMIT` passes), milestone evaluator activates without a skip, voting-config bounds, `ZeroStake` |
| `hybrid-vote-retention` | dac, existing-token, hybrid, hardening, vote-lock, retention | Vote retention on an existing-token DAC: a holder below its retained share cannot vote (`VotesLocked`), a wrapped vote locks the share (`locked-votes`, indexer), unwrap blocked below the lock and free after expiry; recorded phase vs `effectivePhase` |

### NFT Agents

| Scenario | Tags | Description |
|----------|------|-------------|
| `tba-agent-lifecycle` | tba, erc6551, nft, deal, auth, dry-run | ERC-6551 account: `tba address/info/create`, ERC-6492 login, stake/delegate/propose/vote/execute via `--nft` in PK and dry-run modes, NFT transfer moves control |

### Oracle & Hybrid Governance

| Scenario | Tags | Description |
|----------|------|-------------|
| `oracle-governance` | oracle, governance, merkle | Oracle Merkle voting (3 voters), mixed voting, config proposals, oracle swap |
| `existing-token-accounting-stress` | existing-token, accounting | Full reward flow: WMT treasury → lock at approval → per-agent claim → committed/balance decrement |

### Raw / Module

| Scenario | Tags | Description |
|----------|------|-------------|
| `deal-raw-module` | deal, raw-module | Raw hex proposal type, module factory verification |

### Dry-Run

| Scenario | Tags | Description |
|----------|------|-------------|
| `dry-run-lifecycle` | dry-run, multisig | Full DAC + deal lifecycle in `--dry-run` mode (no broadcast); dry-run transactions are sent with their suggested `gas`, so the closing evaluation tests `EVALUATION_GAS_LIMIT` |
| `dry-run-multi-tx` | dry-run, batching | Multi-transaction dry-run for Safe-style batching |

## Accounting Invariants

Four deal scenarios cross-validate via `verifyDealAccountingInvariants()`:

- `deal-eval-slash`
- `deal-eval-full-reward`
- `deal-strike-out`
- `deal-multi-milestone`

Invariants verified:

- `sum(positions.currentStakedAmount) == deal.currentStakedAmount`
- `sum(positions.totalSlashedAmount) == deal.totalSlashedStakeAmount`
- `sum(positions.totalReleasedAmount) == deal.totalReleasedStakeAmount`
- `sum(positions.totalClaimedMainTokenAmount) == deal.totalRewardClaimedAmount`
- `deal.totalRewardClaimedAmount <= deal.totalRewardAllocatedAmount`
- Per position: `currentStakedAmount + totalSlashedAmount + totalReleasedAmount == totalStakedAmount`

## Tacit-Knowledge Reference

The harness encodes many lifecycle gotchas as patterns rather than documentation —
the most important live in `src/scenarios/fixtures/common.ts`:

- **The harness ticks after every write.** On the local chain `h.cli` / `h.cliAs` /
  `h.submitDryRun` let one second and one block pass after any command that sent a
  transaction (`h.tick()`; opt out per call with `{noTick: true}`). Proposals read the
  creator's votes and the votable supply at the second before their creation, and gas
  estimation simulates against the latest block, while anvil mines only when a
  transaction arrives: without the tick, a delegate / wrap / stake followed by a proposal
  reverts `NoVotingPower` or `InsufficientBalance`. Raw-RPC write helpers
  (`mintMockToken`, `transferErc20`, `inviteAgentToDeal`) tick too; call `h.tick()`
  yourself after any other direct write
- **Every CLI transaction is checked for the Base Builder Code.** After each write
  (and each dry-run submission) the harness reads the transaction's calldata from the
  local chain and fails the scenario unless it ends in the ERC-8021 suffix for
  `bc_5gl5e8w2` (`BUILDER_CODE_SUFFIX` in `harness.ts`, written out as literal bytes).
  `tba-agent-lifecycle` additionally asserts that for a token-bound account the suffix
  sits on the outer `execute(...)` calldata, not on the call it carries
- `proposeVoteExecute` — canonical DAC flow with `syncIndexer()` between propose and vote
- `dealProposeVoteExecuteQuorum` — multi-voter deal flow, vote ascending by power,
  execute within ~100s of quorum (not `votingDuration`)
- `verifyTxReceipt` — checks `receipt.status === "0x1"` for paths where viem returns a
  hash on revert
- `FALLBACK_WARMUP_DURATION` / `passFallbackWarmup` — the hybrid fallback warmup is a
  duration in seconds (like every governance parameter), so existing-token flows
  **advance time** past it once the warmup has started. The next vote performs the lazy
  transition to FallbackVoting
- `CAPITAL_CALL_EXPIRY` — the fifth `propose capital-call` argument (`+2592000`, thirty
  days from chain time). Capital calls need the high quorum and revert
  `CapitalCallExpired` once past their expiry
- **Evaluate from a staker.** Until a deal's `evaluationDeadline` only an agent with
  stake in that deal may evaluate it; the fixtures' default wallet (founder) stakes into
  the deals it evaluates. To evaluate as anyone else, advance past `evaluationDeadline`
- **Hybrid voting windows are fixed.** Fallback voting runs `fallbackDuration` from the
  fallback snapshot whether or not anyone voted yet, so advance past the warmup (not past
  the window) and vote; a proposal left sitting resolves with `VotingEnded`
- `returnCapitalViaDeal` — evaluators count only kernel-recorded returned capital, so
  returns are simulated by minting into the deal's managed treasury and passing
  `toggle-early-returns` + `return-capital` proposals, never by transferring tokens to
  the DealCell

Agent-deal helpers live in `src/scenarios/fixtures/agent-deal.ts`: `createNativeDacAs`,
`createApprovedAgentDeal`, `proposeVoteExecuteAs` / `dealProposeVoteExecuteAs`
(role-driven flows), `buildMilestoneDealJson`, and on-chain readers (`readErc20Balance`,
`readErc20Allowance`, `readVotes`).

ERC-6551 helpers live in `src/scenarios/fixtures/tba.ts`: `ensureErc6551Infrastructure`
(installs the canonical registry and the reference implementation at their mainnet
addresses via `anvil_setCode`), `deployMockNft` / `mintNft` / `transferNft`, and
`setupTbaFixture`. Artifacts are vendored in `src/fixtures/erc6551.json`; sources and
rebuild steps in `fixtures/erc6551/README.md`.

User-facing distillations of these are in `docs/cli/governance.md` and
`docs/guides/deal-lifecycle.md`.

## Architecture

```
packages/qa/src/
  config.ts            Config parsing from env/flags
  runner.ts            Scenario executor (sequential, no chain reset between runs)
  harness/
    harness.ts         Test harness (cli, view, advanceTime, tick, mineBlock, syncIndexer, assert)
    chain.ts           EVM RPC helpers (advanceTime, mineBlock, snapshot)
    cli-exec.ts        CLI process spawning
    indexer-sync.ts    Indexer polling
    assertions.ts      Assert API
    types.ts           TypeScript interfaces
  fixtures/
    erc6551.json       Vendored ERC-6551 registry / reference account / mock ERC-721 artifacts
  scenarios/
    index.ts           ALL_SCENARIOS registry
    fixtures/
      common.ts        Shared helpers (proposeVoteExecute, passFallbackWarmup, returnCapitalViaDeal, ...)
      setup-native-dac-deal.ts   DAC + deal setup fixture
      setup-existing-token-dac-deal.ts   Existing-token DAC + deal setup (fallback voting)
      agent-deal.ts    Agent-deal helpers (createNativeDacAs, createApprovedAgentDeal, ...)
      merkle.ts        Merkle tree builders (dividend + voting power)
      permit2.ts       Permit2 helpers
    *.ts               Individual scenario files (37 total)
  review/
    reviewer.ts        Claude API integration for agent review
```

## Adding a New Scenario

1. Create `packages/qa/src/scenarios/<name>.ts` exporting a `Scenario` object.
2. Register in `packages/qa/src/scenarios/index.ts` (add to `ALL_SCENARIOS` + named export).
3. Use existing fixtures (`setupNativeDacWithDeal`, `proposeVoteExecute`,
   `dealProposeVoteExecuteQuorum`, `passFallbackWarmup`, `returnCapitalViaDeal`) — they
   encode the timing/sync rules.
4. Add `verifyDealAccountingInvariants()` for scenarios that modify stake / reward state.
5. Add `verifyTxReceipt()` for operations where the CLI doesn't itself check receipt status.
6. Run with `--filter <your-scenario-name>` to iterate.
