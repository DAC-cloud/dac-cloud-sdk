import {MANTISSA} from "./scale";
import type {GovernanceStrategyConfig, VotingConfig} from "./types";

/**
 * Bounds the contracts enforce on governance configuration (`GovernanceLimits` /
 * `VotingConfigLib`). They are sanity checks: values outside them revert
 * `InvalidVotingConfig` on-chain. Percents are scaled by 1e18.
 */
export const GOVERNANCE_LIMITS = {
  /** Floor for quorum, high quorum and a non-zero blocking percent: 0.1%. */
  MIN_PERCENT: 10n ** 15n,
  /** 100%. */
  SCALE: MANTISSA,
  /** Cap for every duration: 365 days. */
  MAX_DURATION: 365n * 24n * 60n * 60n,
  /** Cap for `qualification`: 50%. */
  MAX_QUALIFICATION: MANTISSA / 2n,
  /** A CAST_VETO_DEAL creator needs at least this share of votable supply: 0.1%. */
  MIN_VETO_QUALIFICATION: 10n ** 15n,
  /** Distinct stakers a deal admits over its lifetime. */
  MAX_DEAL_HOLDERS: 100n,
  /** A dividend payout can be claimed for this long after it was executed. */
  DIVIDEND_CLAIM_WINDOW: 365n * 24n * 60n * 60n,
} as const;

function fail(label: string, detail: string): never {
  throw new Error(`InvalidVotingConfig: ${label} ${detail}`);
}

function requirePercent(value: bigint, field: string, label: string, opts: {zeroAllowed?: boolean} = {}): void {
  if (opts.zeroAllowed && value === 0n) return;
  if (value < GOVERNANCE_LIMITS.MIN_PERCENT || value > GOVERNANCE_LIMITS.SCALE) {
    fail(
      label,
      `${field} = ${value} is outside ${opts.zeroAllowed ? "0 or " : ""}[1e15 (0.1%), 1e18 (100%)]. `
      + "Percents are scaled by 1e18: 50% is 500000000000000000, not 50.",
    );
  }
}

function requireDuration(value: bigint, field: string, label: string, opts: {zeroAllowed?: boolean} = {}): void {
  if (opts.zeroAllowed && value === 0n) return;
  if (value <= 0n || value > GOVERNANCE_LIMITS.MAX_DURATION) {
    fail(label, `${field} = ${value} must be between 1 second and 365 days (${GOVERNANCE_LIMITS.MAX_DURATION} s).`);
  }
}

/**
 * Client-side mirror of `VotingConfigLib.validate`: the rules shared by DAC voting
 * configs, deal voting configs and the voting slice of a hybrid strategy. Throws
 * with the offending field instead of letting the transaction revert.
 */
export function validateVotingConfig(config: VotingConfig, label = "voting config"): void {
  requirePercent(config.quorumPercent, "quorumPercent", label);
  requirePercent(config.highQuorumPercent, "highQuorumPercent", label);
  if (config.quorumPercent > config.highQuorumPercent) {
    fail(label, `quorumPercent (${config.quorumPercent}) must not exceed highQuorumPercent (${config.highQuorumPercent}).`);
  }
  requirePercent(config.blockingPercent, "blockingPercent", label, {zeroAllowed: true});
  requireDuration(config.duration, "duration", label);
  requireDuration(config.executionValidityDuration, "executionValidityDuration", label);
  if (config.qualification < 0n || config.qualification > GOVERNANCE_LIMITS.MAX_QUALIFICATION) {
    fail(label, `qualification = ${config.qualification} must be between 0 and 5e17 (50%).`);
  }
}

/**
 * Client-side mirror of `HybridGovernanceSchema._validateStrategyConfig` (existing-token
 * DACs). The oracle-address requirement of oracle-primary mode is checked on-chain only.
 */
export function validateGovernanceStrategyConfig(config: GovernanceStrategyConfig, label = "governance strategy"): void {
  validateVotingConfig(
    {
      quorumPercent: config.quorumPercent,
      blockingPercent: config.blockingPercent,
      highQuorumPercent: config.highQuorumPercent,
      duration: config.duration,
      qualification: config.qualification,
      executionValidityDuration: config.executionValidityDuration,
    },
    label,
  );
  if (config.blockingPercent === 0n && (config.blockingOnAllProposals || config.blockingOnHighQuorum)) {
    fail(label, "blockingOnAllProposals / blockingOnHighQuorum need a non-zero blockingPercent.");
  }
  if (config.oraclePrimaryEnabled) {
    requireDuration(config.oraclePublishDeadline, "oraclePublishDeadline", label);
  } else {
    requireDuration(config.oraclePublishDeadline, "oraclePublishDeadline", label, {zeroAllowed: true});
  }
  requireDuration(config.fallbackWarmupDuration, "fallbackWarmupDuration", label);
  requireDuration(config.fallbackDuration, "fallbackDuration", label);
  if (config.voteRetentionPercent < 0n || config.voteRetentionPercent > GOVERNANCE_LIMITS.SCALE) {
    fail(label, `voteRetentionPercent = ${config.voteRetentionPercent} must be between 0 and 1e18 (100%).`);
  }
  if (config.voteLockDuration < 0n || config.voteLockDuration > GOVERNANCE_LIMITS.MAX_DURATION) {
    fail(label, `voteLockDuration = ${config.voteLockDuration} must be at most 365 days (${GOVERNANCE_LIMITS.MAX_DURATION} s).`);
  }
  if (config.voteLockDuration > 0n && config.voteRetentionPercent === 0n) {
    fail(label, "voteLockDuration > 0 requires voteRetentionPercent > 0 (a lock with no share would lock nothing).");
  }
}

/**
 * A native DAC is deployed with only `defaultQuorum`; the cell derives
 * `highQuorum = (100% + quorum) / 2` and `blocking = (100% - quorum) / 2` from it
 * and validates the result. A raw `50` (meant as 50%) reverts the deployment.
 */
export function validateNativeDefaultQuorum(defaultQuorum: bigint): void {
  validateVotingConfig(
    {
      quorumPercent: defaultQuorum,
      highQuorumPercent: (GOVERNANCE_LIMITS.SCALE + defaultQuorum) / 2n,
      blockingPercent: defaultQuorum > GOVERNANCE_LIMITS.SCALE ? 0n : (GOVERNANCE_LIMITS.SCALE - defaultQuorum) / 2n,
      duration: 7n * 24n * 60n * 60n,
      qualification: 0n,
      executionValidityDuration: 24n * 60n * 60n,
    },
    "native DAC defaultQuorum:",
  );
}

/** `ceil(weight × voteRetentionPercent / 1e18)`: the votes a wrapped vote must still hold, and then locks. */
export function retainedVotes(weight: bigint, voteRetentionPercent: bigint): bigint {
  const product = weight * voteRetentionPercent;
  return product === 0n ? 0n : (product - 1n) / GOVERNANCE_LIMITS.SCALE + 1n;
}

/**
 * Transferable balance of an account whose delegate carries a vote lock:
 * `min(balance, votes(delegate) - locked(delegate))`. An account that has not
 * delegated is not affected by locks; pass its balance through unchanged.
 */
export function transferableUnderVoteLock(args: {balance: bigint; delegateVotes: bigint; delegateLocked: bigint}): bigint {
  const free = args.delegateVotes > args.delegateLocked ? args.delegateVotes - args.delegateLocked : 0n;
  return args.balance < free ? args.balance : free;
}
