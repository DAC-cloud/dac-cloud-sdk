import {step} from "../harness/index.js";
import type {Harness, Scenario} from "../harness/types.js";
import {
  buildVotingPowerMerkleTree,
  FALLBACK_WARMUP_DURATION,
  mintMockToken,
  passFallbackWarmup,
  readPastVotes,
  resolveUnderlyingToken,
  sameAddress,
} from "./fixtures/index.js";

/**
 * Scenario: Hybrid governance — fallback paths when the oracle does not deliver
 *
 * `oracle-governance` covers the happy path (snapshot published, primary voting).
 * This one covers what operators do when the publisher misses or the oracle is
 * gone, and the explicit phase-transition commands that drive it:
 *
 *   1. Oracle-primary DAC created with an oracle; `oracle set-publisher` + `oracle status`
 *   1b. A snapshot published in time binds the proposal without any activation call:
 *      past the deadline `begin-warmup` is refused, the schedule puts the proposal in
 *      primary voting while the recorded phase still says "awaiting", and a vote works
 *   2. Publisher misses the deadline → `proposal begin-warmup` (rejected before the
 *      deadline), FallbackWarmup ends at its snapshot time (phaseEndTime == snapshotTime,
 *      trigger time + warmup), `proposal activate-fallback` (rejected before the snapshot
 *      time has passed), vote, execute
 *   3. `oracle deactivate` (irreversible) → `proposal trigger-fallback` on a pending
 *      proposal, lazy transition on the first vote, execute
 *   4. With the oracle inactive, `begin-warmup` is allowed right away on new proposals
 */
export const hybridFallbackPathsScenario: Scenario = {
  name: "hybrid-fallback-paths",
  description: "Oracle outage handling: begin-warmup, activate-fallback, oracle deactivate + trigger-fallback, phase state",
  tags: ["dac", "existing-token", "hybrid", "oracle", "fallback"],

  async run(h: Harness) {
    if (!h.config.isLocalChain) {
      h.log("This scenario requires local chain. Skipping.");
      return;
    }

    const {assert, config} = h;
    const founder = config.wallets.founder;
    const spare = config.wallets.agent4;
    if (!founder || !spare) throw new Error("founder + agent4 wallets required");

    const underlyingToken = resolveUnderlyingToken(h);
    const oraclePublishDeadline = 60;

    await mintMockToken(h, {token: underlyingToken, to: founder.address, amount: "10000000000000000000000"});

    // ══════════════════════════════════════════════════════════════
    // PHASE 1: oracle + oracle-primary DAC
    // ══════════════════════════════════════════════════════════════

    let oracleAddress: string;
    await step(h, "deploy-oracle", async () => {
      const cli = await h.cli([
        "oracle", "deploy", founder.address, founder.address,
        "--config", config.configPath, "--pretty-print",
      ]);
      oracleAddress = cli.data.oracleAddress as string;
      assert.isAddress(oracleAddress, "oracle deployed");
      return {cli, command: ["oracle", "deploy"]};
    });

    let dacAddress: string;
    let wrappedToken: string;
    await step(h, "create-oracle-primary-dac", async () => {
      const cli = await h.cli([
        "create-existing-token",
        "--name", "Fallback Paths DAC",
        "--description", "QA: hybrid fallback paths on oracle outage",
        "--symbol", "FBDAC",
        "--underlying-token", underlyingToken,
        "--treasury-seed-amount", "1000000000000000000000",
        "--governance-oracle", oracleAddress!,
        "--oracle-primary-enabled",
        "--quorum-percent", "50",
        "--blocking-percent", "0",
        "--high-quorum-percent", "75",
        "--voting-duration", "3600",
        "--qualification", "0",
        "--execution-validity-duration", "86400",
        "--oracle-publish-deadline", String(oraclePublishDeadline),
        "--fallback-warmup-duration", String(FALLBACK_WARMUP_DURATION),
        "--fallback-duration", "3600",
        "--auto-delegate", "--auto-approve",
        "--config", config.configPath, "--pretty-print",
      ]);
      dacAddress = cli.data.dac as string;
      wrappedToken = (cli.data.wrappedMainToken ?? cli.data.mainToken) as string;
      assert.isAddress(dacAddress, "DAC deployed");
      assert.isAddress(wrappedToken, "wrapped main token deployed");
      assert.truthy(sameAddress(cli.data.governanceOracle, oracleAddress), "DAC bound to the oracle");
      return {cli, command: ["create-existing-token", "--oracle-primary-enabled"]};
    });

    await h.syncIndexer();

    // Wrapped voting power for the fallback phases.
    await h.cli([
      "wrap", "--amount", "500000000000000000000", "--dac", dacAddress!, "--auto-approve",
      "--config", config.configPath, "--pretty-print",
    ]);

    await step(h, "oracle-set-publisher", async () => {
      const cli = await h.cli([
        "oracle", "set-publisher", spare.address, "true",
        "--governance-oracle", oracleAddress!, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "set-publisher tx");

      await h.syncIndexer();
      const statusCli = await h.cli([
        "oracle", "status", "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      const oracle = statusCli.data.oracles as Record<string, unknown>;
      assert.equal(oracle.active, true, "oracle active for the DAC");
      const publishers = (oracle.publishers as Array<Record<string, unknown>>) ?? [];
      assert.truthy(publishers.some((p) => sameAddress(p.address, spare.address) && p.allowed === true), "new publisher indexed as allowed");
      return {cli, command: ["oracle", "set-publisher"], indexerSnapshot: oracle};
    });

    async function proposalState(proposalId: string): Promise<Record<string, unknown>> {
      await h.syncIndexer();
      const cli = await h.cli([
        "proposal", "state", proposalId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      return cli.data;
    }

    async function propose(amount: string): Promise<string> {
      const cli = await h.cli([
        "propose", "mint-agent-tokens", amount, founder.address, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      // Phase commands resolve the proposal address through the indexer.
      await h.syncIndexer();
      return String(cli.data.proposalId ?? cli.data.id ?? "");
    }

    // ══════════════════════════════════════════════════════════════
    // PHASE 1b: a timely snapshot is honoured without activation
    // ══════════════════════════════════════════════════════════════

    const timelyId = await propose("200000000000000000000");
    const timelyTree = buildVotingPowerMerkleTree([
      {voter: founder.address as `0x${string}`, amount: 1000000000000000000000n},
      {voter: spare.address as `0x${string}`, amount: 1000000000000000000n},
    ]);

    await step(h, "publish-in-time-without-activating", async () => {
      const state = await proposalState(timelyId);
      const schedule = state.schedule as Record<string, unknown>;
      assert.equal(state.effectivePhase, "AWAITING_ORACLE_SNAPSHOT", "awaiting the oracle after creation");
      const cli = await h.cli([
        "oracle", "publish", timelyId, String(schedule.primarySnapshotTime), timelyTree.root, String(timelyTree.totalVotingPower),
        "--governance-oracle", oracleAddress!, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "snapshot published before the deadline");
      return {cli, command: ["oracle", "publish"], indexerSnapshot: state};
    });

    await h.advanceTime(oraclePublishDeadline + 10);

    await step(h, "timely-snapshot-binds-after-deadline", async () => {
      // Nobody activated primary voting and the deadline has passed. The snapshot was
      // published in time, so the proposal is in primary voting, not on its way to fallback.
      const cli = await h.cli([
        "proposal", "begin-warmup", timelyId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "fallback warmup is refused while a timely snapshot exists");
      assert.includes(String(cli.data.error ?? cli.stdout), "NotAllowed", "reverts NotAllowed");

      const state = await proposalState(timelyId);
      const schedule = state.schedule as Record<string, unknown>;
      assert.equal(state.currentPhase, "AWAITING_ORACLE_SNAPSHOT", "recorded phase lags: no transaction touched the proposal");
      assert.equal(state.effectivePhase, "PRIMARY_VOTING", "schedule: primary voting since the snapshot was published");
      assert.equal(state.votingOpen, true, "voting is open");
      assert.equal(
        String(schedule.primaryVotingEndTime),
        String(BigInt(String(schedule.oracleSnapshotPublishedAt)) + 3600n),
        "primary voting runs voting-duration from the publication time",
      );
      return {cli, command: ["proposal", "begin-warmup", "(timely snapshot)"], indexerSnapshot: state};
    });

    await step(h, "vote-without-activation", async () => {
      // The vote applies the pending transition itself, with the scheduled times.
      const voteCli = await h.cli([
        "proposal", "vote-merkle", timelyId, "true", "0", "1000000000000000000000", timelyTree.proofs[0].join(","),
        "--dac", dacAddress!, "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(voteCli.data.txHash, "merkle vote accepted without activate-primary");
      await h.advanceTime(10);
      const cli = await h.cli([
        "execute", timelyId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "execute tx");
      const state = await proposalState(timelyId);
      assert.equal(state.executed, true, "proposal executed through primary voting");
      assert.truthy(BigInt(String(state.merkleVoteCount ?? "0")) > 0n, "merkle vote counted");
      return {cli, command: ["vote-merkle + execute"], indexerSnapshot: state};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 2: publisher misses the deadline
    // ══════════════════════════════════════════════════════════════

    const missedId = await propose("1000000000000000000000");

    await step(h, "state-awaiting-oracle-snapshot", async () => {
      const state = await proposalState(missedId);
      assert.equal(state.currentPhase, "AWAITING_ORACLE_SNAPSHOT", "new proposal awaits the oracle snapshot");
      return {cli: {data: state, stdout: "", stderr: "", exitCode: 0, durationMs: 0}, command: ["proposal", "state"], indexerSnapshot: state};
    });

    await step(h, "begin-warmup-before-deadline-rejected", async () => {
      const cli = await h.cli([
        "proposal", "begin-warmup", missedId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "warmup cannot start while the oracle may still publish");
      assert.includes(String(cli.data.error ?? cli.stdout), "NotAllowed", "reverts NotAllowed");
      return {cli, command: ["proposal", "begin-warmup", "(early)"]};
    });

    await h.advanceTime(oraclePublishDeadline + 10);

    await step(h, "begin-warmup", async () => {
      const cli = await h.cli([
        "proposal", "begin-warmup", missedId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "begin-warmup tx");

      const state = await proposalState(missedId);
      assert.equal(state.currentPhase, "FALLBACK_WARMUP", "proposal in FallbackWarmup");
      const warmupStart = BigInt(String(state.phaseStartTime ?? "0"));
      const fallbackSnapshotTime = BigInt(String(state.snapshotTime ?? "0"));
      assert.truthy(warmupStart > 0n, "warmup start time recorded");
      assert.equal(
        String(fallbackSnapshotTime),
        String(warmupStart + BigInt(FALLBACK_WARMUP_DURATION)),
        "fallback snapshot time = warmup start + fallbackWarmupDuration (seconds)",
      );
      assert.equal(String(state.phaseEndTime), String(state.snapshotTime), "warmup ends at the fallback snapshot time");
      // Warmup starts at the oracle deadline, not when begin-warmup happened to be called.
      const missedSchedule = state.schedule as Record<string, unknown>;
      assert.equal(String(warmupStart), String(missedSchedule.oracleSnapshotDeadline), "warmup started at the oracle deadline (scheduled time)");
      assert.equal(state.effectivePhase, "FALLBACK_WARMUP", "schedule agrees: fallback warmup");
      assert.equal(state.phaseEndBlock, undefined, "no block-denominated phase end");
      assert.equal(state.snapshotBlock, undefined, "no block-denominated snapshot");
      return {cli, command: ["proposal", "begin-warmup"], indexerSnapshot: state};
    });

    await step(h, "activate-fallback-before-snapshot-rejected", async () => {
      const cli = await h.cli([
        "proposal", "activate-fallback", missedId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "fallback voting cannot open before the snapshot time has passed");
      assert.includes(String(cli.data.error ?? cli.stdout), "NotAllowed", "reverts NotAllowed");
      return {cli, command: ["proposal", "activate-fallback", "(early)"]};
    });

    await passFallbackWarmup(h);

    await step(h, "activate-fallback", async () => {
      const cli = await h.cli([
        "proposal", "activate-fallback", missedId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "activate-fallback tx");
      const state = await proposalState(missedId);
      assert.equal(state.currentPhase, "FALLBACK_VOTING", "proposal in FallbackVoting");
      assert.truthy(BigInt(String(state.totalVotingPower ?? "0")) > 0n, "wrapped electorate counted at the fallback snapshot");
      assert.truthy(BigInt(String(state.phaseEndTime ?? "0")) > 0n, "voting phase ends at a time");
      // The electorate is the wrapped voting power checkpointed at the snapshot timestamp.
      const votesAtSnapshot = await readPastVotes(h, wrappedToken!, founder.address, BigInt(String(state.snapshotTime)));
      assert.equal(String(votesAtSnapshot), String(state.totalVotingPower), "getPastVotes(snapshotTime) matches the fallback electorate");
      return {cli, command: ["proposal", "activate-fallback"], indexerSnapshot: state};
    });

    await step(h, "vote-execute-missed-oracle-proposal", async () => {
      await h.advanceTime(10);
      await h.cli([
        "vote", "proposal", missedId, "true", "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      await h.advanceTime(3700);
      const cli = await h.cli([
        "execute", missedId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "execute tx");
      const state = await proposalState(missedId);
      assert.equal(state.currentPhase, "RESOLVED", "proposal resolved");
      assert.equal(state.executed, true, "proposal executed through the fallback path");
      assert.equal(state.resolvedWithoutElectorate, false, "resolved with a real electorate");
      return {cli, command: ["execute"], indexerSnapshot: state};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 3: oracle deactivated → emergency fallback
    // ══════════════════════════════════════════════════════════════

    const pendingId = await propose("500000000000000000000");

    await step(h, "trigger-fallback-while-oracle-active-rejected", async () => {
      const cli = await h.cli([
        "proposal", "trigger-fallback", pendingId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "emergency fallback needs an inactive oracle");
      assert.includes(String(cli.data.error ?? cli.stdout), "NotAllowed", "reverts NotAllowed");
      return {cli, command: ["proposal", "trigger-fallback", "(oracle active)"]};
    });

    await step(h, "oracle-deactivate", async () => {
      // A publisher deactivates the oracle for this DAC; irreversible.
      const cli = await h.cli([
        "oracle", "deactivate", "--governance-oracle", oracleAddress!, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "deactivate tx");

      await h.syncIndexer();
      // The indexer models per-DAC deactivation by clearing the DAC's oracle link.
      // (GovernanceOracle.active is not flipped by GovernanceOracleDeactivated — known gap.)
      const dacCli = await h.view("dac", ["--dac", dacAddress!]);
      const dac = dacCli.data.dac as Record<string, unknown>;
      assert.falsy(dac.governanceOracleAddress, "DAC no longer linked to the deactivated oracle in the indexer");
      return {cli, command: ["oracle", "deactivate"], indexerSnapshot: dac};
    });

    await step(h, "trigger-fallback", async () => {
      const cli = await h.cli([
        "proposal", "trigger-fallback", pendingId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "trigger-fallback tx");
      const state = await proposalState(pendingId);
      assert.equal(state.currentPhase, "FALLBACK_WARMUP", "emergency fallback moved the proposal into warmup");
      return {cli, command: ["proposal", "trigger-fallback"], indexerSnapshot: state};
    });

    await step(h, "lazy-transition-on-vote", async () => {
      // No explicit activate-fallback: the first vote past the snapshot time
      // performs the transition itself.
      await passFallbackWarmup(h);
      await h.advanceTime(10);
      const voteCli = await h.cli([
        "vote", "proposal", pendingId, "true", "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(voteCli.data.txHash, "vote tx");
      const state = await proposalState(pendingId);
      // The single wrapped holder carries the whole electorate, so the same vote
      // that opened FallbackVoting also resolved the proposal.
      assert.truthy(
        state.currentPhase === "FALLBACK_VOTING" || state.currentPhase === "RESOLVED",
        `vote lazily activated fallback voting (phase ${String(state.currentPhase)})`,
      );
      assert.truthy(BigInt(String(state.yesVotes ?? "0")) > 0n, "vote counted in the fallback phase");

      await h.advanceTime(3700);
      const cli = await h.cli([
        "execute", pendingId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "execute tx");
      return {cli, command: ["vote + execute"], indexerSnapshot: state};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 4: new proposals after deactivation
    // ══════════════════════════════════════════════════════════════

    await step(h, "begin-warmup-immediately-when-oracle-inactive", async () => {
      const lateId = await propose("100000000000000000000");
      const cli = await h.cli([
        "proposal", "begin-warmup", lateId, "--dac", dacAddress!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "begin-warmup tx without waiting for the deadline");
      const state = await proposalState(lateId);
      assert.equal(state.currentPhase, "FALLBACK_WARMUP", "warmup started immediately");
      return {cli, command: ["proposal", "begin-warmup", "(oracle inactive)"], indexerSnapshot: state};
    });
  },
};
