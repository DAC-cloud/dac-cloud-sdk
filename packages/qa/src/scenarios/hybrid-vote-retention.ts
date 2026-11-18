import {formatViemError, hybridDacManagementProposalAbi} from "@dac-cloud/core";
import {createPublicClient, http, type Address, type Hex} from "viem";
import {step} from "../harness/index.js";
import type {CliResult, Harness, Scenario} from "../harness/types.js";
import {
  FALLBACK_WARMUP_DURATION,
  mintMockToken,
  passFallbackWarmup,
  readVotes,
  resolveUnderlyingToken,
} from "./fixtures/index.js";

function errorText(cli: CliResult): string {
  return String(cli.data.error ?? cli.stderr ?? cli.stdout);
}

/**
 * Scenario: Vote retention on an existing-token DAC (unwrap lock for voting)
 *
 * With `voteRetentionPercent > 0` a wrapped vote has a cost: the voter must still hold
 * that share of its snapshot weight when it votes, and the vote locks the share for
 * `voteLockDuration`. Capital that wrapped to vote cannot leave in the next block.
 *
 *   1. Wrapped-only DAC with 50% retention and a 2h lock; strategy indexed
 *   2. Two wrapped holders; a proposal starts in FallbackWarmup; past the snapshot the
 *      schedule says FallbackVoting while the recorded phase still says warmup
 *   3. A holder that unwrapped below its retained share after the snapshot cannot vote
 *      (`VotesLocked`): CLI pre-check and the contract itself
 *   4. The other holder votes: the vote reports and sets the lock (`locked-votes`,
 *      indexer); unwrapping below the lock reverts, unwrapping down to it works
 *   5. The lock expires by time and the rest unwraps
 */
export const hybridVoteRetentionScenario: Scenario = {
  name: "hybrid-vote-retention",
  description: "Existing-token DAC vote retention: retained share required to vote, locked after a wrapped vote, unwrap blocked until expiry",
  tags: ["dac", "existing-token", "hybrid", "hardening", "vote-lock", "retention"],

  async run(h: Harness) {
    if (!h.config.isLocalChain) {
      h.log("This scenario requires local chain (time manipulation). Skipping.");
      return;
    }

    const {assert, config} = h;
    const founder = config.wallets.founder;
    const leaver = config.wallets.agent2;
    if (!founder || !leaver) throw new Error("founder + agent2 wallets required");

    const underlyingToken = resolveUnderlyingToken(h);
    const publicClient = createPublicClient({transport: http(config.localRpcUrl)});

    const stake = 1000000000000000000000n;      // each holder wraps 1000
    const retained = stake / 2n;                 // 50% retention
    const voteLockDuration = 2 * 3600;

    await mintMockToken(h, {token: underlyingToken, to: founder.address, amount: "10000000000000000000000"});

    // ══════════════════════════════════════════════════════════════
    // PHASE 1: DAC with vote retention
    // ══════════════════════════════════════════════════════════════

    let dac: string;
    let wrapped: string;

    await step(h, "create-dac-with-vote-retention", async () => {
      const cli = await h.cli([
        "create-existing-token",
        "--name", "QA Vote Retention DAC",
        "--description", "QA: wrapped votes keep capital exposed",
        "--symbol", "QVRT",
        "--underlying-token", underlyingToken,
        "--treasury-seed-amount", "1000000000000000000000",
        "--quorum-percent", "50",
        "--blocking-percent", "0",
        "--high-quorum-percent", "75",
        "--voting-duration", "3600",
        "--qualification", "0",
        "--execution-validity-duration", "86400",
        "--oracle-publish-deadline", "30",
        "--fallback-warmup-duration", String(FALLBACK_WARMUP_DURATION),
        "--fallback-duration", "3600",
        "--vote-retention-percent", "50",
        "--vote-lock-duration", String(voteLockDuration),
        "--auto-delegate", "--auto-approve",
        "--config", config.configPath, "--pretty-print",
      ]);
      dac = cli.data.dac as string;
      wrapped = (cli.data.wrappedMainToken ?? cli.data.mainToken) as string;
      assert.isAddress(dac, "DAC deployed");
      const strategy = cli.data.governanceStrategy as Record<string, unknown>;
      assert.equal(String(strategy.voteRetentionPercent), "500000000000000000", "strategy: 50% vote retention");
      assert.equal(String(strategy.voteLockDuration), String(voteLockDuration), "strategy: 2h vote lock");

      await h.syncIndexer();
      const dacCli = await h.view("dac", ["--dac", dac]);
      const record = dacCli.data.dac as Record<string, unknown>;
      assert.equal(String(record.voteRetentionPercent), "500000000000000000", "indexer: voteRetentionPercent");
      assert.equal(String(record.voteLockDuration), String(voteLockDuration), "indexer: voteLockDuration");
      return {cli, command: ["create-existing-token", "--vote-retention-percent"], indexerSnapshot: record};
    });

    await step(h, "two-wrapped-holders", async () => {
      const cli = await h.cli([
        "wrap", "--amount", String(stake), "--dac", dac!, "--auto-approve",
        "--config", config.configPath, "--pretty-print",
      ]);
      // A third-party wrap leaves the recipient undelegated: it delegates itself.
      await h.cli([
        "wrap", "--amount", String(stake), "--recipient", leaver.address, "--dac", dac!, "--auto-approve",
        "--config", config.configPath, "--pretty-print",
      ]);
      await h.syncIndexer();
      await h.cliAs("agent2", ["delegate", "--dac", dac!]);
      assert.equal(String(await readVotes(h, wrapped!, founder.address)), String(stake), "founder votes");
      assert.equal(String(await readVotes(h, wrapped!, leaver.address)), String(stake), "second holder votes");
      return {cli, command: ["wrap", "wrap --recipient", "delegate"]};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 2: proposal; recorded phase vs schedule
    // ══════════════════════════════════════════════════════════════

    let proposalId: string;
    let proposalAddress: Address;

    async function proposalState(): Promise<Record<string, unknown>> {
      await h.syncIndexer();
      const cli = await h.cli([
        "proposal", "state", proposalId, "--dac", dac,
        "--config", config.configPath, "--pretty-print",
      ]);
      return cli.data;
    }

    await step(h, "propose", async () => {
      const cli = await h.cli([
        "propose", "mint-agent-tokens", "1000000000000000000000", founder.address, "--dac", dac!,
        "--config", config.configPath, "--pretty-print",
      ]);
      proposalId = String(cli.data.proposalId);
      proposalAddress = cli.data.proposalAddress as Address;
      assert.defined(cli.data.txHash, "proposal created");

      const state = await proposalState();
      const schedule = state.schedule as Record<string, unknown>;
      assert.equal(state.effectivePhase, "FALLBACK_WARMUP", "wrapped-only DAC: warmup from creation");
      assert.equal(String(schedule.voteRetentionPercent), "500000000000000000", "retention frozen on the proposal");
      assert.equal(
        String(schedule.fallbackVotingEndTime),
        String(BigInt(String(schedule.fallbackSnapshotTime)) + 3600n),
        "fallback voting window is fixed: snapshot + fallback-duration",
      );
      return {cli, command: ["propose", "mint-agent-tokens"], indexerSnapshot: state};
    });

    await passFallbackWarmup(h);

    await step(h, "schedule-ahead-of-recorded-phase", async () => {
      const state = await proposalState();
      // No transaction touched the proposal since creation: the chain still records
      // warmup, the schedule says voting has been open since the snapshot.
      assert.equal(state.currentPhase, "FALLBACK_WARMUP", "recorded phase: still warmup");
      assert.equal(state.effectivePhase, "FALLBACK_VOTING", "schedule: fallback voting");
      assert.equal(state.votingOpen, true, "voting is open");
      return {cli: {data: state, stdout: "", stderr: "", exitCode: 0, durationMs: 0}, command: ["proposal", "state"], indexerSnapshot: state};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 3: a holder that left below its retained share cannot vote
    // ══════════════════════════════════════════════════════════════

    await step(h, "voter-below-retained-share-refused", async () => {
      // Weight at the snapshot is 1000; unwrapping 600 leaves 400, below the 500 it must retain.
      const unwrapCli = await h.cliAs("agent2", ["unwrap", "--amount", String(stake * 6n / 10n), "--dac", dac!]);
      assert.defined(unwrapCli.data.txHash, "unwrap before voting is free (no lock yet)");

      const cli = await h.cliAs("agent2", ["vote", "proposal", proposalId!, "true", "--dac", dac!], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "the vote is refused");
      assert.includes(errorText(cli), "VotesLocked", "CLI explains VotesLocked");

      // The contract rule itself.
      let message = "(call succeeded)";
      try {
        await publicClient.simulateContract({
          address: proposalAddress!,
          abi: hybridDacManagementProposalAbi,
          functionName: "voteWrapped",
          args: [true],
          account: leaver.address as Address,
        });
      } catch (error) {
        message = formatViemError(error);
      }
      assert.includes(message, "VotesLocked", "contract reverts VotesLocked below the retained share");
      return {cli, command: ["unwrap", "vote proposal", "(below retained share)"]};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 4: a wrapped vote locks the retained share
    // ══════════════════════════════════════════════════════════════

    let lockedUntil: bigint;

    await step(h, "vote-locks-retained-share", async () => {
      const cli = await h.cli([
        "vote", "proposal", proposalId!, "true", "--dac", dac!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "wrapped vote accepted");
      assert.equal(String(cli.data.lockedVotes), String(retained), "vote reports the locked share: ceil(weight × 50%)");
      assert.equal(String(cli.data.voteLockDuration), String(voteLockDuration), "vote reports the lock duration");

      const receipt = await publicClient.getTransactionReceipt({hash: cli.data.txHash as Hex});
      const block = await publicClient.getBlock({blockNumber: receipt.blockNumber});
      lockedUntil = block.timestamp + BigInt(voteLockDuration);

      const lockCli = await h.cli([
        "locked-votes", founder.address, "--dac", dac!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.equal(String(lockCli.data.lockedVotes), String(retained), "locked-votes: retained share locked");
      assert.equal(String(lockCli.data.lockedUntil), String(lockedUntil), "locked until vote time + lock duration");
      assert.equal(String(lockCli.data.transferable), String(stake - retained), "transferable = balance − locked");

      await h.syncIndexer();
      const locksCli = await h.view("vote-locks", ["--dac", dac!]);
      const locks = (locksCli.data.voteLocks as Array<Record<string, unknown>> | undefined) ?? [];
      const lock = locks.find((entry) => String(entry.account).toLowerCase() === founder.address.toLowerCase());
      assert.equal(String(lock?.amount), String(retained), "indexer: lock amount");
      assert.equal(String(lock?.until), String(lockedUntil), "indexer: lock expiry");
      return {cli, command: ["vote proposal", "locked-votes"], indexerSnapshot: {voteLocks: locks} as Record<string, unknown>};
    });

    await step(h, "unwrap-below-lock-reverts", async () => {
      const cli = await h.cli([
        "unwrap", "--amount", String(retained + 1n), "--dac", dac!,
        "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "unwrapping into the locked share is refused");
      assert.includes(errorText(cli), "VotesLocked", "VotesLocked");
      return {cli, command: ["unwrap", "(below lock)"]};
    });

    await step(h, "unwrap-down-to-lock", async () => {
      const cli = await h.cli([
        "unwrap", "--amount", String(stake - retained), "--dac", dac!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "votes above the lock move freely");
      assert.equal(String(await readVotes(h, wrapped!, founder.address)), String(retained), "exactly the locked share remains");
      return {cli, command: ["unwrap", "(down to lock)"]};
    });

    await step(h, "execute", async () => {
      // The founder's 1000 of 2000 votable met the 50% quorum on its vote.
      const cli = await h.cli([
        "execute", proposalId!, "--dac", dac!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "execute tx");
      const state = await proposalState();
      assert.equal(state.executed, true, "proposal executed");
      return {cli, command: ["execute"], indexerSnapshot: state};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 5: the lock expires by time
    // ══════════════════════════════════════════════════════════════

    await step(h, "lock-expires-and-rest-unwraps", async () => {
      await h.advanceTime(voteLockDuration + 60);
      const lockCli = await h.cli([
        "locked-votes", founder.address, "--dac", dac!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.equal(String(lockCli.data.lockedVotes), "0", "lock expired on its own");

      const cli = await h.cli([
        "unwrap", "--amount", String(retained), "--dac", dac!,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.defined(cli.data.txHash, "the retained share unwraps after the lock");
      assert.equal(String(await readVotes(h, wrapped!, founder.address)), "0", "nothing left wrapped");
      return {cli, command: ["locked-votes", "unwrap"]};
    });
  },
};
