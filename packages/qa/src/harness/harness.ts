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
import {advanceTime as chainAdvanceTime, mineBlock as chainMineBlock} from "./chain.js";
import {syncIndexer as doSyncIndexer} from "./indexer-sync.js";
import {createAssertApi} from "./assertions.js";
import {createSubmitDryRun} from "./dry-run.js";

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

  // A CLI call that may have changed chain state: any failed call (a multi-step
  // command can fail after its first transaction) or output that carries a tx hash.
  function wroteToChain(args: string[], result: CliResult): boolean {
    if (args.includes("--dry-run")) return false;
    if (result.exitCode !== 0) return true;
    return Object.entries(result.data).some(
      ([key, value]) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value) && /(^txHash$|Tx$)/.test(key),
    );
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
      return await submitDryRunRaw(role, args, opts);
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
