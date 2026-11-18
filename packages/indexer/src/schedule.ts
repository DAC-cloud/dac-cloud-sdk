/**
 * Effective phase of a hybrid (existing-token DAC) proposal.
 *
 * On-chain phase transitions are lazy: a proposal nobody touches emits nothing, and a
 * transition that is emitted carries the *scheduled* times. `Proposal.currentPhase` in
 * the indexer is therefore only the last recorded phase. The effective phase follows
 * from the schedule fields the indexer stores and the current chain time:
 *
 *   resolved                                  -> RESOLVED
 *   fallbackWarmupStartTime <= now             -> FALLBACK_WARMUP until fallbackSnapshotTime,
 *                                                 then FALLBACK_VOTING until fallbackVotingEndTime
 *   primaryVotingStartTime set (timely oracle) -> PRIMARY_VOTING until primaryVotingEndTime
 *   otherwise                                  -> AWAITING_ORACLE_SNAPSHOT
 *
 * A voting phase whose window has passed is reported as `VOTING_ENDED`: the next
 * transaction touching the proposal resolves it with `resolutionTime = phaseEndTime`.
 */
export type HybridEffectivePhase =
  | "AWAITING_ORACLE_SNAPSHOT"
  | "PRIMARY_VOTING"
  | "FALLBACK_WARMUP"
  | "FALLBACK_VOTING"
  | "VOTING_ENDED"
  | "RESOLVED";

type Numeric = string | number | bigint | null | undefined;

export interface HybridScheduleFields {
  proposalVariant?: string | null;
  resolved?: boolean | null;
  primaryVotingStartTime?: Numeric;
  primaryVotingEndTime?: Numeric;
  fallbackWarmupStartTime?: Numeric;
  fallbackSnapshotTime?: Numeric;
  fallbackVotingEndTime?: Numeric;
}

export interface HybridEffectiveSchedule {
  phase: HybridEffectivePhase;
  /** When the effective phase started; undefined while awaiting the oracle. */
  phaseStartTime?: bigint;
  /** Last second of the effective phase (the fallback snapshot time during warmup). */
  phaseEndTime?: bigint;
  /** True when a vote cast now would be inside a voting window. */
  votingOpen: boolean;
}

function toBigInt(value: Numeric): bigint | undefined {
  return value === null || value === undefined ? undefined : BigInt(value);
}

/**
 * Derive the effective phase of a hybrid proposal at chain time `now` (seconds).
 * Returns undefined for native and deal proposals, which have a single voting phase.
 */
export function deriveHybridPhase(proposal: HybridScheduleFields, now: bigint | number): HybridEffectiveSchedule | undefined {
  if (proposal.proposalVariant !== "DAC_HYBRID") {
    return undefined;
  }
  if (proposal.resolved) {
    return {phase: "RESOLVED", votingOpen: false};
  }
  const time = BigInt(now);

  const warmupStart = toBigInt(proposal.fallbackWarmupStartTime);
  const fallbackSnapshot = toBigInt(proposal.fallbackSnapshotTime);
  const fallbackEnd = toBigInt(proposal.fallbackVotingEndTime);
  if (warmupStart !== undefined && warmupStart <= time) {
    if (fallbackSnapshot === undefined || time <= fallbackSnapshot) {
      return {phase: "FALLBACK_WARMUP", phaseStartTime: warmupStart, phaseEndTime: fallbackSnapshot, votingOpen: false};
    }
    if (fallbackEnd === undefined || time <= fallbackEnd) {
      return {phase: "FALLBACK_VOTING", phaseStartTime: fallbackSnapshot, phaseEndTime: fallbackEnd, votingOpen: true};
    }
    return {phase: "VOTING_ENDED", phaseStartTime: fallbackSnapshot, phaseEndTime: fallbackEnd, votingOpen: false};
  }

  const primaryStart = toBigInt(proposal.primaryVotingStartTime);
  const primaryEnd = toBigInt(proposal.primaryVotingEndTime);
  if (primaryStart !== undefined) {
    if (primaryEnd === undefined || time <= primaryEnd) {
      return {phase: "PRIMARY_VOTING", phaseStartTime: primaryStart, phaseEndTime: primaryEnd, votingOpen: true};
    }
    return {phase: "VOTING_ENDED", phaseStartTime: primaryStart, phaseEndTime: primaryEnd, votingOpen: false};
  }

  return {phase: "AWAITING_ORACLE_SNAPSHOT", phaseEndTime: warmupStart, votingOpen: false};
}
