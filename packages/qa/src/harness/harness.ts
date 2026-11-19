import type {
  AssertApi,
  AssertionResult,
  CliOpts,
  CliResult,
  Harness,
  QaConfig,
  StepResult,
} from "./types.js";
import {execCli, execCliAs} from "./cli-exec.js";
import {advanceTime as chainAdvanceTime, getTransactionInput, mineBlock as chainMineBlock} from "./chain.js";
import {syncIndexer as doSyncIndexer} from "./indexer-sync.js";
import {createAssertApi} from "./assertions.js";
import {createSubmitDryRun} from "./dry-run.js";

/**
 * DAC Cloud's Base Builder Code as it must appear at the very end of a transaction's
 * calldata (ERC-8021, schema 0): "bc_5gl5e8w2" in ASCII, its length 0x0b, schema id
 * 0x00, then the 16-byte marker. Written out literally rather than taken from the SDK's
 * encoder, so a change to the embedded code or its encoding cannot pass unnoticed.
 */
export const BUILDER_CODE_SUFFIX = "62635f35676c35653877320b0080218021802180218021802180218021";

export function createHarness(config: QaConfig): Harness {
  const steps: StepResult[] = [];
  let currentAssertions: AssertionResult[] = [];

  function log(message: string): void {
    const ts = new Date().toISOString().slice(11, 23);
    console.log(`  [${ts}] ${message}`);
  }

  // One second and one block on the local chain. Anvil automines a block per
  // transaction and stamps it with the wall clock, so two CLI writes a few hundred
  // milliseconds apart share a timestamp and nothing new is mined until the next
  // transaction. The contracts read votes at the second before a proposal's creation
  // (and gas estimation simulates against the latest block), so without this a
  // delegate/wrap/stake followed by a proposal reverts NoVotingPower or
  // InsufficientBalance. Live chains keep producing blocks; the contracts' own
  // seed-all.sh ticks the same way between scripts.
  async function tick(): Promise<void> {
    if (config.isLocalChain) {
      await chainAdvanceTime(config, 1);
    }
  }

  // Hashes of the transactions a CLI call reports having sent (`txHash`, `approveTx`,
  // `delegateTx`, ...).
  function sentTransactions(result: CliResult): {key: string; hash: string}[] {
    return Object.entries(result.data)
      .filter(([key, value]) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value) && /(^txHash$|Tx$)/.test(key))
      .map(([key, value]) => ({key, hash: value as string}));
  }

  // A CLI call that may have changed chain state: any failed call (a multi-step
  // command can fail after its first transaction) or output that carries a tx hash.
  function wroteToChain(args: string[], result: CliResult): boolean {
    if (args.includes("--dry-run")) return false;
    if (result.exitCode !== 0) return true;
    return sentTransactions(result).length > 0;
  }

  // Suite-wide invariant: every transaction that originates from the CLI, whether it
  // broadcast it itself or emitted it for an external signer, ends in the Builder Code
  // suffix. For an ERC-6551 write that is the outer `execute(...)` calldata.
  async function assertAttributed(source: string, transactions: {key: string; hash: string}[]): Promise<void> {
    if (!config.isLocalChain) return;
    for (const {key, hash} of transactions) {
      const input = await getTransactionInput(config.localRpcUrl, hash);
      if (!input?.toLowerCase().endsWith(BUILDER_CODE_SUFFIX)) {
        throw new Error(
          `Missing Base Builder Code: ${key} ${hash} of \`${source}\` does not end in the ERC-8021 suffix `
          + `(calldata tail: ${input ? input.slice(-64) : "transaction not found"}).`,
        );
      }
    }
  }

  async function cli(args: string[], opts?: CliOpts): Promise<CliResult> {
    log(`$ dac ${args.join(" ")}`);
    let result: CliResult;
    try {
      result = await execCli(config, args, opts);
    } catch (error) {
      if (!opts?.noTick) await tick();
      throw error;
    }
    if (result.exitCode === 0) {
      const action = result.data.action ?? "ok";
      log(`  → ${action} (${result.durationMs}ms)`);
    } else {
      log(`  → FAILED (exit ${result.exitCode}, ${result.durationMs}ms)`);
    }
    if (!args.includes("--dry-run")) await assertAttributed(`dac ${args.slice(0, 3).join(" ")}`, sentTransactions(result));
    if (!opts?.noTick && wroteToChain(args, result)) await tick();
    return result;
  }

  async function cliAs(role: string, args: string[], opts?: CliOpts): Promise<CliResult> {
    log(`$ dac [as ${role}] ${args.join(" ")}`);
    let result: CliResult;
    try {
      result = await execCliAs(config, role, args, opts);
    } catch (error) {
      if (!opts?.noTick) await tick();
      throw error;
    }
    if (result.exitCode === 0) {
      const action = result.data.action ?? "ok";
      log(`  → ${action} (${result.durationMs}ms)`);
    } else {
      log(`  → FAILED (exit ${result.exitCode}, ${result.durationMs}ms)`);
    }
    if (!args.includes("--dry-run")) await assertAttributed(`dac ${args.slice(0, 3).join(" ")}`, sentTransactions(result));
    if (!opts?.noTick && wroteToChain(args, result)) await tick();
    return result;
  }

  async function advanceTime(seconds: number): Promise<void> {
    log(`⏩ advance time +${seconds}s`);
    await chainAdvanceTime(config, seconds);
  }

  async function mineBlock(): Promise<void> {
    log(`⛏ mine block`);
    await chainMineBlock(config);
  }

  async function syncIndexer(opts?: {timeoutMs?: number}): Promise<void> {
    log(`⏳ syncing indexer...`);
    await doSyncIndexer(config, opts);
    log(`  → indexer synced`);
  }

  async function view(resource: string, args: string[], opts?: CliOpts): Promise<CliResult> {
    return cli(["view", resource, ...args], opts);
  }

  async function dealView(resource: string, args: string[], opts?: CliOpts): Promise<CliResult> {
    return cli(["deal", "view", resource, ...args], opts);
  }

  const submitDryRunRaw = createSubmitDryRun(config, log);
  const submitDryRun: Harness["submitDryRun"] = async (role, args, opts) => {
    try {
      const submitted = await submitDryRunRaw(role, args, opts);
      // The transaction data came out of the CLI's dry-run and was signed as it is.
      await assertAttributed(
        `dac ${args.slice(0, 3).join(" ")} --dry-run`,
        submitted.receipts.map((receipt, index) => ({key: `tx[${index}]`, hash: receipt.transactionHash})),
      );
      return submitted;
    } finally {
      if (!opts?.noTick) await tick();
    }
  };

  const assert: AssertApi = createAssertApi(currentAssertions);

  function recordStep(step: StepResult): void {
    steps.push(step);
    currentAssertions = [];
    (assert as ReturnType<typeof createAssertApi>); // assertions reset handled via collector ref
  }

  function getSteps(): StepResult[] {
    return steps;
  }

  return {
    config,
    cli,
    cliAs,
    submitDryRun,
    advanceTime,
    tick,
    mineBlock,
    syncIndexer,
    view,
    dealView,
    assert,
    recordStep,
    getSteps,
    log,
  };
}

/**
 * Helper: run a CLI command, query indexer, assert, and record as a single step.
 */
export async function step(
  h: Harness,
  label: string,
  fn: (assertions: AssertionResult[]) => Promise<{
    cli: CliResult;
    indexerSnapshot?: Record<string, unknown>;
    command: string[];
  }>,
): Promise<CliResult> {
  const assertions: AssertionResult[] = [];
  // Temporarily redirect assertions to this step's collector
  const originalAssert = (h as {assert: AssertApi}).assert;
  (h as {assert: AssertApi}).assert = createAssertApi(assertions);

  try {
    const result = await fn(assertions);

    h.recordStep({
      label,
      command: result.command,
      cli: result.cli,
      indexerSnapshot: result.indexerSnapshot,
      assertions,
      timestamp: new Date().toISOString(),
    });

    return result.cli;
  } finally {
    (h as {assert: AssertApi}).assert = originalAssert;
  }
}
