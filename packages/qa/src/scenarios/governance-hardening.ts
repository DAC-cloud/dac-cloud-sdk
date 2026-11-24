import {dacCellAbi, dealManagerAbi, EVALUATION_GAS_LIMIT, formatViemError, HOOKED_CALL_GAS_LIMIT, votingProposalAbi} from "@dac-cloud/core";
import {createPublicClient, http, type Address, type Hex} from "viem";
import {step} from "../harness/index.js";
import type {CliResult, Harness, Scenario} from "../harness/types.js";
import {getChainTimestamp, proposeVoteExecute, sameAddress, setupNativeDacWithDeal} from "./fixtures/index.js";

const DAY = 86400;

/** A step that made no CLI call of its own: carries the observed values for the reviewer. */
function observed(data: Record<string, unknown>): CliResult {
  return {data, stdout: "", stderr: "", exitCode: 0, durationMs: 0};
}

function errorText(cli: CliResult): string {
  return String(cli.data.error ?? cli.stderr ?? cli.stdout);
}

/**
 * Scenario: Governance hardening rules (November 2026 contracts)
 *
 * One native DAC with an approved deal, walked through the rules the hardening round
 * added. Each rule is checked where a user meets it (the CLI) and, where the CLI only
 * pre-checks, against the contract itself by simulation.
 *
 *   1. Deal facts: `approvedAt` and `holdersCount` are indexed, the milestone evaluator
 *      activated without a skip; a zero stake is refused
 *   2. Voting-config bounds: a sub-0.1% quorum and quorum > high quorum are refused
 *   3. Vote in the creation second reverts `VotingNotStarted`
 *   4. Vote lock: with qualification > 0 the creator's qualifying votes are locked for
 *      the voting period: `locked-votes`, a blocked re-delegation (`VotesLocked`), the
 *      indexer's lock history, and expiry by time
 *   5. Capital calls: an expiry in the past is refused, the proposal takes the high
 *      quorum, the expiry is indexed, a live call is fulfilled, an expired one is hidden
 *      from `join` and reverts `CapitalCallExpired`
 *   6. Evaluation gating: a non-staker cannot evaluate before `evaluationDeadline`
 *      (`NotAllowed`); after it a main-token holder can, a stranger cannot
 *      (`NotAuthorized`); the evaluation closes the deal through the close hook, which
 *      needs its 5M stipend (a 3M limit reverts `InsufficientGas`, 8M passes)
 */
export const governanceHardeningScenario: Scenario = {
  name: "governance-hardening",
  description: "Hardening rules: vote locks, VotingNotStarted, capital-call expiry + high quorum, evaluation gating, config bounds, zero stake",
  tags: ["dac", "deal", "governance", "hardening", "vote-lock", "capital-call", "evaluation"],

  async run(h: Harness) {
    if (!h.config.isLocalChain) {
      h.log("This scenario requires local chain (time manipulation). Skipping.");
      return;
    }

    const {assert, config} = h;
    const founder = config.wallets.founder;
    const holder = config.wallets.agent3;     // becomes a main-token holder, never stakes
    const stranger = config.wallets.agent5;   // holds nothing in this DAC
    if (!founder || !holder || !stranger) throw new Error("founder, agent3, agent5 wallets required");

    const publicClient = createPublicClient({transport: http(config.localRpcUrl)});

    // Run a simulated call that must revert with `errorName`; returns the decoded error.
    async function expectRevert(label: string, errorName: string, call: () => Promise<unknown>): Promise<string> {
      let message = "(call succeeded)";
      try {
        await call();
      } catch (error) {
        message = formatViemError(error);
      }
      assert.includes(message, errorName, label);
      return message;
    }

    // ══════════════════════════════════════════════════════════════
    // PHASE 1: DAC + approved deal; deal facts
    // ══════════════════════════════════════════════════════════════

    const evaluationDeadlineDelta = 8 * DAY;
    const ctx = await setupNativeDacWithDeal(h, {
      dacName: "QA Hardening DAC",
      dealName: "QA Hardening Deal",
      evaluationDeadlineDelta,
      milestones: [{expectedReturn: "1000000000000000000000", timestampDelta: 7 * DAY}],
    });
    const dac = ctx.dacAddress;

    await step(h, "deal-approval-facts", async () => {
      const cli = await h.dealView("deal", ["--deal-address", ctx.dealAddress]);
      const deal = cli.data.deal as Record<string, unknown>;
      assert.truthy(BigInt(String(deal.approvedAt ?? "0")) > 0n, "indexer: approvedAt recorded at approval");
      assert.equal(String(deal.holdersCount), "1", "indexer: one distinct staker (holdersCount)");
      assert.equal(deal.closeHookFailed, false, "indexer: no close-hook failure");
      // The milestone evaluator implements onDealActivated: approval ran it, nothing skipped.
      assert.equal(deal.evaluatorActivationSkipped, false, "indexer: milestone evaluator activated at approval (no EvaluatorActivationSkipped)");
      return {cli, command: ["deal", "view", "deal"], indexerSnapshot: deal};
    });

    await step(h, "zero-stake-refused", async () => {
      const cli = await h.cli([
        "deal", "stake", "0", "--deal-address", ctx.dealCell, "--dac", dac,
        "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "a stake of zero is refused");
      assert.includes(errorText(cli), "ZeroStake", "ZeroStake");
      return {cli, command: ["deal", "stake", "0"]};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 2: voting-config bounds, then a config with qualification
    // ══════════════════════════════════════════════════════════════

    await step(h, "voting-config-below-floor-refused", async () => {
      // 0.05% quorum: below the 0.1% floor that catches unit mistakes.
      const cli = await h.cli([
        "propose", "update-voting-config", "0.05", "0", "75", "3600", "1", "86400",
        "--dac", dac, "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "quorum below 0.1% is refused");
      assert.includes(errorText(cli), "InvalidVotingConfig", "InvalidVotingConfig");
      return {cli, command: ["propose", "update-voting-config", "(quorum 0.05%)"]};
    });

    await step(h, "voting-config-quorum-above-high-refused", async () => {
      const cli = await h.cli([
        "propose", "update-voting-config", "80", "0", "75", "3600", "1", "86400",
        "--dac", dac, "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "quorum above high quorum is refused");
      assert.includes(errorText(cli), "InvalidVotingConfig", "InvalidVotingConfig");
      return {cli, command: ["propose", "update-voting-config", "(quorum > high)"]};
    });

    const votingDuration = 3600;
    await step(h, "set-qualification", async () => {
      // quorum 50%, blocking off, high quorum 75%, 1h voting, 1% qualification, 1d execution.
      const proposalId = await proposeVoteExecute(h, dac, [
        "propose", "update-voting-config", "50", "0", "75", String(votingDuration), "1", "86400",
      ]);
      await h.syncIndexer();
      const cli = await h.view("dac", ["--dac", dac]);
      const record = cli.data.dac as Record<string, unknown>;
      assert.equal(String(record.votingQualification), "10000000000000000", "qualification is 1%");
      assert.equal(String(record.votingDuration), String(votingDuration), "voting duration is 1h");
      return {cli: observed({proposalId}), command: ["propose", "update-voting-config"], indexerSnapshot: record};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 3: VotingNotStarted + the creator's vote lock
    // ══════════════════════════════════════════════════════════════

    let lockProposalId: string;
    let lockProposalAddress: Address;
    let creationTime: bigint;

    await step(h, "vote-in-creation-second-reverts", async () => {
      // No tick: the creation block stays the latest one.
      const cli = await h.cli([
        "propose", "mint-agent-tokens", "1000000000000000000", founder.address,
        "--dac", dac, "--config", config.configPath, "--pretty-print",
      ], {noTick: true});
      lockProposalId = String(cli.data.proposalId);
      lockProposalAddress = cli.data.proposalAddress as Address;

      const receipt = await publicClient.getTransactionReceipt({hash: cli.data.txHash as Hex});
      const block = await publicClient.getBlock({blockNumber: receipt.blockNumber});
      creationTime = block.timestamp;

      const snapshotTime = await publicClient.readContract({
        address: lockProposalAddress, abi: votingProposalAbi, functionName: "snapshotTime",
      });
      assert.equal(String(snapshotTime), String(creationTime - 1n), "snapshot is the second before creation");

      // A vote in the creation block: voting opens the second after.
      const message = await expectRevert("vote in the creation second reverts VotingNotStarted", "VotingNotStarted", () =>
        publicClient.simulateContract({
          address: lockProposalAddress,
          abi: votingProposalAbi,
          functionName: "vote",
          args: [true],
          account: founder.address as Address,
          blockNumber: receipt.blockNumber,
        }));
      await h.tick();
      return {cli: observed({proposalId: lockProposalId, creationTime, snapshotTime, voteError: message}), command: ["propose + simulated vote"]};
    });

    let lockedAmount: bigint;

    await step(h, "creator-votes-locked", async () => {
      const cli = await h.cli([
        "locked-votes", founder.address, "--dac", dac,
        "--config", config.configPath, "--pretty-print",
      ]);
      const votes = BigInt(String(cli.data.votes));
      lockedAmount = BigInt(String(cli.data.lockedVotes));
      // The founder holds the whole votable supply, so the lock is 1% of its votes.
      assert.equal(String(lockedAmount), String(votes / 100n), "locked = votable supply × qualification (1%)");
      assert.equal(String(cli.data.lockedUntil), String(creationTime + BigInt(votingDuration)), "locked until creation + voting duration");
      assert.equal(
        String(cli.data.transferable),
        String(BigInt(String(cli.data.balance)) - lockedAmount),
        "transferable = balance − locked",
      );
      return {cli, command: ["locked-votes"]};
    });

    await step(h, "redelegation-under-lock-reverts", async () => {
      // Moving every vote away would take the creator below its lock.
      const cli = await h.cli([
        "delegate", "--delegatee", holder.address, "--dac", dac,
        "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "re-delegation below the lock is refused");
      assert.includes(errorText(cli), "VotesLocked", "VotesLocked");
      return {cli, command: ["delegate", "(under lock)"]};
    });

    await step(h, "vote-lock-indexed", async () => {
      await h.syncIndexer();
      const locksCli = await h.view("vote-locks", ["--dac", dac]);
      const locks = (locksCli.data.voteLocks as Array<Record<string, unknown>> | undefined) ?? [];
      const lock = locks.find((entry) => sameAddress(entry.account, founder.address));
      assert.defined(lock, "VotesLocked indexed for the creator");
      assert.equal(String(lock?.amount), String(lockedAmount), "indexed lock amount");
      assert.equal(String(lock?.until), String(creationTime + BigInt(votingDuration)), "indexed lock expiry");

      const accountsCli = await h.view("governance-accounts", ["--dac", dac]);
      const accounts = (accountsCli.data.governanceAccounts as Array<Record<string, unknown>> | undefined) ?? [];
      const account = accounts.find((entry) => String(entry.accountId).toLowerCase().includes(founder.address.toLowerCase()));
      assert.equal(String(account?.lockedVotesAmount), String(lockedAmount), "governance account carries the latest lock");
      return {cli: locksCli, command: ["view", "vote-locks"], indexerSnapshot: {voteLocks: locks, account} as Record<string, unknown>};
    });

    await step(h, "lock-outlives-early-resolution", async () => {
      await h.advanceTime(10);
      await h.cli([
        "vote", "proposal", lockProposalId!, "true", "--dac", dac,
        "--config", config.configPath, "--pretty-print",
      ]);
      const cli = await h.cli([
        "locked-votes", founder.address, "--dac", dac,
        "--config", config.configPath, "--pretty-print",
      ]);
      // Quorum resolved the proposal on that vote; the lock keeps its full period.
      assert.equal(String(cli.data.lockedVotes), String(lockedAmount), "lock still held after the proposal resolved early");
      return {cli, command: ["vote + locked-votes"]};
    });

    await step(h, "lock-expires-by-time", async () => {
      await h.advanceTime(votingDuration + 100);
      await h.cli([
        "execute", lockProposalId!, "--dac", dac,
        "--config", config.configPath, "--pretty-print",
      ]);
      const cli = await h.cli([
        "locked-votes", founder.address, "--dac", dac,
        "--config", config.configPath, "--pretty-print",
      ]);
      assert.equal(String(cli.data.lockedVotes), "0", "lock expired on its own");
      assert.equal(String(cli.data.transferable), String(cli.data.balance), "whole balance transferable again");
      return {cli, command: ["execute + locked-votes"]};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 4: capital calls carry an expiry and need the high quorum
    // ══════════════════════════════════════════════════════════════

    const callTokens = "1000000000000000000000"; // 1000 main tokens, no cash leg

    await step(h, "capital-call-past-expiry-refused", async () => {
      const cli = await h.cli([
        "propose", "capital-call", holder.address, ctx.treasuryToken, callTokens, "0", "1",
        "--dac", dac, "--config", config.configPath, "--pretty-print",
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "an expiry in the past is refused");
      assert.includes(errorText(cli), "CapitalCallExpired", "CapitalCallExpired");
      return {cli, command: ["propose", "capital-call", "(expired)"]};
    });

    let liveCallId: string;
    await step(h, "capital-call-live", async () => {
      liveCallId = await proposeVoteExecute(h, dac, [
        "propose", "capital-call", holder.address, ctx.treasuryToken, callTokens, "0", `+${DAY}`,
      ]);
      await h.syncIndexer();

      const proposalsCli = await h.view("proposals", ["--dac", dac]);
      const proposals = proposalsCli.data.proposals as Array<Record<string, unknown>>;
      const proposal = proposals.find((entry) => String(entry.proposalNumericId) === liveCallId);
      assert.defined(proposal, "capital-call proposal indexed");
      const total = BigInt(String(proposal?.totalVotingPower ?? "0"));
      assert.equal(String(proposal?.quorum), String(total * 3n / 4n), "capital call takes the high quorum (75%)");

      const callsCli = await h.view("capital-calls", ["--dac", dac]);
      const calls = callsCli.data.capitalCalls as Array<Record<string, unknown>>;
      const call = calls.find((entry) => String(entry.nonce) === liveCallId);
      assert.defined(call, "capital call indexed");
      const expiry = BigInt(String(call?.expiry ?? "0"));
      const created = BigInt(String(proposal?.createdBlockTimestamp ?? "0"));
      assert.truthy(expiry > created + BigInt(DAY) - 60n && expiry <= created + BigInt(DAY), "expiry ≈ proposal time + 1 day");
      return {cli: callsCli, command: ["propose", "capital-call"], indexerSnapshot: {proposal, call} as Record<string, unknown>};
    });

    await step(h, "capital-call-fulfilled-before-expiry", async () => {
      const cli = await h.cliAs("agent3", ["join", "--dac", dac]);
      assert.defined(cli.data.txHash, "live capital call fulfilled");
      const call = cli.data.call as Record<string, unknown>;
      assert.equal(String(call.nonce), liveCallId!, "auto-selected the live call");
      return {cli, command: ["join"]};
    });

    let expiredCallId: string;
    const shortValidity = 2 * 3600;
    await step(h, "capital-call-expires", async () => {
      // Two hours: long enough to pass the vote, short enough to let lapse.
      expiredCallId = await proposeVoteExecute(h, dac, [
        "propose", "capital-call", holder.address, ctx.treasuryToken, callTokens, "0", `+${shortValidity}`,
      ]);
      await h.advanceTime(shortValidity);
      await h.syncIndexer();

      const auto = await h.cliAs("agent3", ["join", "--dac", dac], {allowFailure: true});
      assert.notEqual(auto.exitCode, 0, "join finds nothing to fulfil");
      assert.includes(errorText(auto), "unexpired", "the expired call is hidden from auto-selection");

      const explicit = await h.cliAs("agent3", [
        "join", "--dac", dac,
        "--treasury-token", ctx.treasuryToken, "--recipient", holder.address,
        "--token-amount", callTokens, "--cash-amount", "0", "--nonce", expiredCallId,
      ], {allowFailure: true});
      assert.notEqual(explicit.exitCode, 0, "fulfilling the expired call reverts");
      assert.includes(errorText(explicit), "CapitalCallExpired", "CapitalCallExpired");

      // The contract rule itself, without the CLI in between.
      await expectRevert("fulfillCapitalCall reverts CapitalCallExpired after the expiry", "CapitalCallExpired", () =>
        publicClient.simulateContract({
          address: dac as Address,
          abi: dacCellAbi,
          functionName: "fulfillCapitalCall",
          args: [{
            treasuryToken: ctx.treasuryToken as Address,
            nonce: BigInt(expiredCallId),
            tokenRecipient: holder.address as Address,
            tokenAmount: BigInt(callTokens),
            cashAmount: 0n,
          }],
          account: holder.address as Address,
        }));
      return {cli: explicit, command: ["join", "(expired call)"]};
    });

    // ══════════════════════════════════════════════════════════════
    // PHASE 5: who may evaluate, and when
    // ══════════════════════════════════════════════════════════════

    const simulateEvaluate = (caller: string, gas?: bigint) => publicClient.simulateContract({
      address: ctx.dealManagerAddress as Address,
      abi: dealManagerAbi,
      functionName: "evaluateDeal",
      args: [BigInt(ctx.dealNumericId), 0n],
      account: caller as Address,
      gas,
    });

    await step(h, "non-staker-cannot-evaluate-early", async () => {
      // agent3 holds main tokens (from the capital call) but no stake in the deal.
      const cli = await h.cliAs("agent3", [
        "deal", "evaluate", "--deal-address", ctx.dealAddress, "--dac", dac,
      ], {allowFailure: true});
      assert.notEqual(cli.exitCode, 0, "a non-staker cannot evaluate before the evaluation deadline");
      assert.includes(errorText(cli), "NotAllowed", "CLI explains NotAllowed");
      await expectRevert("contract reverts NotAllowed for a non-staker before the deadline", "NotAllowed", () => simulateEvaluate(holder.address));
      return {cli, command: ["deal", "evaluate", "(non-staker, early)"]};
    });

    await step(h, "advance-past-evaluation-deadline", async () => {
      const now = await getChainTimestamp(h);
      const evaluationDeadline = ctx.chainTimestamp + evaluationDeadlineDelta;
      assert.truthy(now < evaluationDeadline, "still before the evaluation deadline");
      await h.advanceTime(evaluationDeadline - now + 60);
      return {cli: observed({now, evaluationDeadline}), command: ["advanceTime"]};
    });

    await step(h, "stranger-cannot-evaluate-late", async () => {
      const message = await expectRevert(
        "contract reverts NotAuthorized for an address holding nothing in the DAC",
        "NotAuthorized",
        () => simulateEvaluate(stranger.address),
      );
      return {cli: observed({error: message}), command: ["simulate evaluateDeal", "(stranger, late)"]};
    });

    await step(h, "closing-evaluation-keeps-close-stipend", async () => {
      // This evaluation slashes in full and closes the deal. The close hook is guaranteed
      // 5M gas (contracts 18b3f57; was 1M), so the old 3M suggestion no longer reaches the
      // close, while the current EVALUATION_GAS_LIMIT does.
      const message = await expectRevert(
        `a closing evaluation at ${HOOKED_CALL_GAS_LIMIT} gas reverts InsufficientGas (close-hook stipend is 5M)`,
        "InsufficientGas",
        () => simulateEvaluate(holder.address, HOOKED_CALL_GAS_LIMIT),
      );
      await simulateEvaluate(holder.address, EVALUATION_GAS_LIMIT);
      assert.truthy(true, `a closing evaluation at EVALUATION_GAS_LIMIT (${EVALUATION_GAS_LIMIT}) simulates cleanly`);
      return {
        cli: observed({lowLimit: HOOKED_CALL_GAS_LIMIT, lowLimitError: message, suggestedLimit: EVALUATION_GAS_LIMIT}),
        command: ["simulate evaluateDeal", "(holder, gas limits)"],
      };
    });

    await step(h, "holder-evaluates-after-deadline", async () => {
      const cli = await h.cliAs("agent3", [
        "deal", "evaluate", "--deal-address", ctx.dealAddress, "--dac", dac,
      ]);
      assert.defined(cli.data.txHash, "a main-token holder evaluates once the deadline has passed");
      assert.falsy(cli.data.closeHookFailed, "close hook ran");

      await h.syncIndexer();
      const dealCli = await h.dealView("deal", ["--deal-address", ctx.dealAddress]);
      const deal = dealCli.data.deal as Record<string, unknown>;
      // The milestone passed with nothing returned: full slash, and the evaluation closes
      // the deal, which runs the module's close hook inside its guaranteed gas stipend.
      assert.equal(deal.closed, true, "the missed milestone closed the deal");
      assert.equal(deal.closeHookFailed, false, "indexer: close hook did not fail");
      return {cli, command: ["deal", "evaluate", "(holder, late)"], indexerSnapshot: deal};
    });
  },
};
