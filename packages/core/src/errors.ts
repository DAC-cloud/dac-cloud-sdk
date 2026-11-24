import {BaseError, ContractFunctionRevertedError} from "viem";
import {toFunctionSelector} from "viem";

export const dacErrorSignatures = [
  "error NotAllowed()",
  "error NotAuthorized()",
  "error NotInitialized()",
  "error AlreadyInitialized()",
  "error NotFound()",
  "error InvalidVotingConfig()",
  "error NoVotingPower()",
  "error ControlledAddressLimitReached()",
  "error ControlledAddressNotContract()",
  "error ControlledAddressHasVotingPower()",
  "error VoteNotPassed()",
  "error ProposalAlreadyExecuted()",
  "error ProposalNotExecutable()",
  "error ProposalAlreadyChallenged()",
  "error MaxSupplyExceeded()",
  "error NotTransferable()",
  "error TransferFailed()",
  "error InsufficientBalance()",
  "error NotEnoughBalance()",
  "error InvalidCapitalCall()",
  "error AlreadyFulfilled()",
  "error LegalWrapperNotSet()",
  "error LegalWrapperExecutionExpected()",
  "error ModuleNotApproved()",
  "error ModuleDisabled()",
  "error GovernanceFactoryNotAccepted()",
  "error InvalidDealAddress()",
  "error InvalidDeal(address deal)",
  "error InvalidDealId(uint256 deal)",
  "error InvalidDealState(address deal)",
  "error InvalidTranche()",
  "error InsufficientTreasury()",
  "error NoStake()",
  "error InsufficientRewards()",
  "error MintBlockedByEvaluator()",
  "error DividendsNotEnabled()",
  "error DividendAlreadyClaimed(uint256 id, address claimer)",
  "error InvalidMerkleProof()",
  "error DividendPayoutExceeded()",
  "error DealNotRecoverable()",
  "error DeadlineNotPassed()",
  "error DealAlreadyApproved()",
  "error NotWhitelistedAgent()",
  "error NotWhitelistDeal()",
  "error DealIsNotApproved()",
  "error DealIsClosed()",
  "error DealIsNotClosed()",
  "error DealInLiquidation()",
  "error ProposalNotSupported()",
  "error InvalidProposal()",
  "error AlreadyExecuted()",
  "error MessageNotAccepted()",
  "error NotStakedAgent()",
  "error TrancheNotExists()",
  "error TrancheAlreadySettled()",
  "error NoClaimableRewards()",
  "error NotResolved()",
  "error VetoNotEnabled()",
  "error VotingEnded()",
  "error VotingNotStarted()",
  "error AlreadyVoted()",
  "error NoFunding()",
  "error ConfigMismatchParams()",
  "error UnsupportedProposal()",
  "error EarlyReturnsNotAllowed()",
  "error PermitExpirationTooShort()",
  "error CapitalWithdrawNotSupported()",
  "error InvalidToken()",
  "error AgentsLimitReached()",
  "error InsufficientStake()",
  "error EvaluatorNotCompatible()",
  "error VotesLocked()",
  "error CapitalCallExpired()",
  "error ZeroStake()",
  "error HoldersLimitReached()",
  "error DividendClaimWindowClosed()",
  "error DividendClaimWindowOpen()",
  "error InsufficientGas()",
] as const;

/**
 * What to do about a revert, for errors that mean one thing wherever they are raised.
 * Keyed by error name and appended by `formatViemError`. Errors the contracts reuse
 * for unrelated conditions (NoVotingPower, InsufficientBalance, NotEnoughBalance) are
 * left out: callers that know the context explain those themselves.
 */
export const DAC_ERROR_HINTS: Record<string, string> = {
  VotingNotStarted: "Voting opens the second after the proposal is created. Wait for the next block and vote again.",
  VotesLocked: "A vote lock is in the way: either this transfer, unwrap, burn or re-delegation would take an account's votes below its locked amount (its own lock, or the lock of the delegate it lends votes to), or the account no longer holds the votes a new lock requires (opening a proposal, casting a retained wrapped vote). See `dac locked-votes`.",
  CapitalCallExpired: "The capital call's expiry has passed (or the proposed expiry is not in the future). An expired call can no longer be fulfilled; a new one needs a new proposal.",
  ZeroStake: "A stake must be greater than zero.",
  HoldersLimitReached: "The deal already admitted 100 distinct stakers over its lifetime; no new staker can join.",
  DividendClaimWindowClosed: "The dividend payout can only be claimed for 365 days after it was executed.",
  DividendClaimWindowOpen: "The payout's claim window is still open; unclaimed dividends can be swept only after it closes.",
  InsufficientGas: "The call needs more gas headroom for a kernel hook. Use eth_estimateGas, or a gas limit of at least 8,000,000 for evaluations (a close needs its 5M stipend), 3,000,000 for capital returns; a deal approval whose evaluator activation hook ran out of gas needs a higher limit.",
};

export const commonOZErrorSignatures = [
  "error ERC5805FutureLookup(uint256 timepoint, uint48 clock)",
  "error ERC5805FutureLookup(uint48 timepoint, uint48 clock)",
  "error ERC5805CheckpointUnorderedInsertion()",
  "error ERC6372InconsistentClock()",
] as const;

export const commonErrorSignatures = [...dacErrorSignatures, ...commonOZErrorSignatures] as const;

const selectorMap = new Map<string, string>();
for (const sig of commonErrorSignatures) {
  const normalized = sig.replace(/^error\s+/, "").replace(/\s+/g, " ").trim();
  const signature = normalized.replace(/^[A-Za-z0-9_]+\s+/, "").trim();
  const selector = toFunctionSelector(signature as `${string}(${string})`).toLowerCase();
  selectorMap.set(selector, signature);
}

function withHint(text: string, errorName: string | undefined): string {
  const hint = errorName ? DAC_ERROR_HINTS[errorName] : undefined;
  return hint ? `${text} — ${hint}` : text;
}

function describeSelector(selector: string): string {
  const signature = selectorMap.get(selector) as string;
  return withHint(`${signature} [selector ${selector}]`, signature.slice(0, signature.indexOf("(")));
}

function extractSelector(text: string): string | undefined {
  const match = text.match(/0x[0-9a-fA-F]{8}/);
  return match?.[0]?.toLowerCase();
}

export function formatViemError(error: unknown): string {
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      if (revert.data?.errorName) {
        const args = revert.data.args?.length ? `(${revert.data.args.map((arg) => String(arg)).join(", ")})` : "()";
        return withHint(`${revert.data.errorName}${args}`, revert.data.errorName);
      }

      const selector = extractSelector(revert.shortMessage ?? "") ?? extractSelector(error.shortMessage ?? "");
      if (selector && selectorMap.has(selector)) {
        return describeSelector(selector);
      }
    }

    const selector = extractSelector(error.shortMessage ?? "");
    if (selector && selectorMap.has(selector)) {
      return describeSelector(selector);
    }

    // Include details for HTTP/transport errors (e.g., backend proxy error body)
    const base = error.shortMessage || error.message;
    if (error.details && error.details !== base) {
      return `${base} — ${error.details}`;
    }
    return base;
  }

  if (error instanceof Error) {
    const selector = extractSelector(error.message);
    if (selector && selectorMap.has(selector)) {
      return describeSelector(selector);
    }
    return error.message;
  }

  return String(error);
}
