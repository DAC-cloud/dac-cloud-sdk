import {
  createPublicClient,
  createWalletClient,
  decodeAbiParameters,
  decodeEventLog,
  encodeFunctionData,
  http,
  type Abi,
  type Address,
  type Chain,
  type ContractFunctionName,
  type Hex,
  type PrivateKeyAccount,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import type {ProtocolManifest} from "@dac-cloud/manifests";
import {
  agentDealAbi,
  agentTokenAbi,
  assetControllerAbi,
  dacFactoryAbi,
  dacCellAbi,
  dealAbi,
  dealCellAbi,
  dealManagerAbi,
  erc20Abi,
  erc20VotesAbi,
  erc6551AccountAbi,
  erc6551RegistryAbi,
  governanceOracleAbi,
  hybridDacManagementProposalAbi,
  moduleFactoryAbi,
  permit2TreasuryAbi,
  votingProposalAbi,
  wrappedMainTokenAbi,
} from "./abi";
import {builderCodeDataSuffix, type BuilderCodesOption} from "./attribution";
import {decodeDealParams, encodeExistingTokenConfig} from "./encoding";
import {
  ERC6551_REGISTRY_ADDRESS,
  ERC6551_VALID_SIGNER_MAGIC,
  ERC6551_ZERO_SALT,
  encodeErc6551Execute,
  type Erc6551AccountInfo,
  type TxExecutor,
} from "./erc6551";
import {resolveSalt} from "./salt";
import {MAX_TRANSACTION_GAS} from "./tx-builder";
import {PROPOSAL_PHASE} from "./types";
import type {
  CapitalCall,
  DACConfig,
  DealParams,
  ExistingTokenDacConfig,
  GovernanceStrategyConfig,
  ProposalParams,
  VoteLock,
  VotingConfig,
} from "./types";
import {retainedVotes, transferableUnderVoteLock, validateNativeDefaultQuorum} from "./validation";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

export interface DacCoreOptions {
  chain: Chain;
  rpcUrl: string;
  protocol: ProtocolManifest;
  account?: PrivateKeyAccount;
  /** Extra fetch options passed to viem's http transport (e.g. auth headers). */
  fetchOptions?: {headers?: Record<string, string>};
  /**
   * How writes are sent. Default: the account signs and sends directly. With an
   * ERC-6551 executor every write becomes `account.execute(to, 0, data, CALL)`,
   * signed by the NFT owner (`account`), so the token-bound account is the
   * protocol-level actor (staker, voter, proposer, token holder).
   */
  executor?: TxExecutor;
  /**
   * How often a submitted transaction's receipt is polled for, in milliseconds
   * (default 1000). viem's own default of 4 seconds makes every write wait up to a
   * full interval whenever the first lookup lands before the block is sealed, which
   * is most of the cost of a write on a 2-second chain.
   */
  pollingIntervalMs?: number;
  /**
   * Base Builder Codes (ERC-8021) appended to the calldata of every transaction this
   * client sends. Default: DAC Cloud's own code (`DAC_CLOUD_BUILDER_CODE`). An app
   * built on the SDK can attribute itself as well, e.g. `[yourCode, DAC_CLOUD_BUILDER_CODE]`,
   * or pass `false` to send no suffix.
   */
  builderCodes?: BuilderCodesOption;
}

export interface DeployDacResult {
  txHash: Hex;
  salt: Hex;
  dac?: Address;
  mainToken?: Address;
  agentToken?: Address;
}

export interface DeployExistingTokenDacResult {
  txHash: Hex;
  salt: Hex;
  dac?: Address;
  mainToken?: Address;
  wrappedMainToken?: Address;
  underlyingToken?: Address;
  agentToken?: Address;
  governanceOracle?: Address;
  assetController?: Address;
  treasurySeedAmount?: bigint;
}

export interface CapitalReturnOutcome {
  /** Funding tokens that reached the DAC treasury, with amounts summed per token. */
  returned: {token: Address; amount: bigint}[];
  /** Funding tokens that could not be returned in this transaction. */
  failedTokens: Address[];
}

/** `DealCell` facts the hardening rules key on. */
export interface DealCellStatus {
  stakeToken: Address;
  approved: boolean;
  closed: boolean;
  /** Approval timestamp, zero before approval. Evaluators measure from here. */
  approvedAt: bigint;
  /** Distinct addresses that ever staked into the deal (kernel cap: 100). */
  holdersCount: bigint;
  approveDeadline: bigint;
  evaluationDeadline: bigint;
  dealDeadline: bigint;
}

/** Vote-lock picture of one account on a DAC governance token. */
export interface VoteLockStatus {
  account: Address;
  balance: bigint;
  /** Zero address when the account has not delegated (locks do not affect it then). */
  delegate: Address;
  /** `getVotes(account)`: votes delegated to the account. */
  votes: bigint;
  /** The account's own lock. */
  locked: VoteLock;
  /** The lock on the account's delegate, the one that can hold its tokens back. */
  delegateLocked: VoteLock;
  /** How much of `balance` can move right now. */
  transferable: bigint;
}

export interface EvaluationAccess {
  allowed: boolean;
  /** Why not, in the contract's terms (`NotAllowed` / `NotAuthorized`). */
  reason?: string;
  isStaker: boolean;
  evaluationDeadline: bigint;
  chainTime: bigint;
}

export interface ProposalQualification {
  qualified: boolean;
  reason?: string;
  /** The second before the latest block: where a proposal created next reads votes. */
  snapshot: bigint;
  pastVotes: bigint;
  currentVotes: bigint;
  votableSupply: bigint;
  /** Votes the creator must exceed: `votableSupply × qualification`. */
  required: bigint;
}

export interface WrappedVoteRetention {
  /** False when the vote would revert `VotesLocked`. */
  ok: boolean;
  reason?: string;
  /** False when the voting phase (and so the snapshot) cannot be told yet. */
  determined: boolean;
  weight: bigint;
  /** `ceil(weight × voteRetentionPercent)`: must still be delegated to the voter, then locked. */
  retained: bigint;
  currentVotes: bigint;
  voteRetentionPercent: bigint;
  voteLockDuration: bigint;
}

export interface DacCoreClient {
  walletClient?: WalletClient;
  protocol: ProtocolManifest;
  /** The address the protocol sees as msg.sender: the ERC-6551 account when one is configured, else the signer. */
  actor?: Address;
  executor: TxExecutor;
  deployDac(args: {config: DACConfig; salt?: Hex; referralUid?: string; deferBirthRole?: Address}): Promise<DeployDacResult>;
  deployExistingTokenDac(args: {config: ExistingTokenDacConfig; salt?: Hex; referralUid?: string}): Promise<DeployExistingTokenDacResult>;
  deployGovernanceOracle(args: {admin: Address; initialPublisher: Address}): Promise<{txHash: Hex; oracleAddress?: Address}>;
  wrapMainToken(args: {wrappedToken: Address; amount: bigint}): Promise<Hex>;
  wrapMainTokenTo(args: {wrappedToken: Address; recipient: Address; amount: bigint}): Promise<Hex>;
  unwrapMainToken(args: {wrappedToken: Address; amount: bigint}): Promise<Hex>;
  unwrapMainTokenTo(args: {wrappedToken: Address; recipient: Address; amount: bigint}): Promise<Hex>;
  createDealProposal(args: {dealManager: Address; params: DealParams}): Promise<Hex>;
  createDealProposalDetailed(args: {dealManager: Address; params: DealParams}): Promise<{txHash: Hex; dealId?: bigint; proposalId?: bigint; dealCell?: Address; dealAddress?: Address; evaluatorAddress?: Address}>;
  createDacManagementProposal(args: {dacCell: Address; params: ProposalParams}): Promise<{txHash: Hex; proposalId?: bigint; proposalAddress?: Address}>;
  voteProposal(args: {proposalAddress: Address; support: boolean}): Promise<Hex>;
  executeDacProposal(args: {dacCell: Address; proposalId: bigint}): Promise<Hex>;
  /**
   * `executeDacProposal` plus what the receipt says about a deal approval: an evaluator
   * without an activation hook, or whose hook reverted for a reason of its own, is skipped
   * (`EvaluatorActivationSkipped`) and the deal is approved regardless. The core
   * revenue evaluator has no hook (it reads `approvedAt`), so it is always listed.
   */
  executeDacProposalDetailed(args: {dacCell: Address; proposalId: bigint}): Promise<{txHash: Hex; evaluatorActivationSkipped: Address[]}>;
  setGovernanceOraclePublisher(args: {governanceOracle: Address; publisher: Address; allowed: boolean}): Promise<Hex>;
  deactivateGovernanceOracle(args: {governanceOracle: Address; dac: Address}): Promise<Hex>;
  publishGovernanceOracleSnapshot(args: {governanceOracle: Address; dac: Address; proposalId: bigint; snapshotTime: bigint; merkleRoot: Hex; totalUnderlyingVotingPower: bigint}): Promise<Hex>;
  activateHybridPrimaryVoting(proposalAddress: Address): Promise<Hex>;
  beginHybridFallbackWarmup(proposalAddress: Address): Promise<Hex>;
  triggerHybridEmergencyFallback(proposalAddress: Address): Promise<Hex>;
  activateHybridFallbackVoting(proposalAddress: Address): Promise<Hex>;
  voteMerkle(args: {proposalAddress: Address; support: boolean; index: bigint; amount: bigint; proof: Hex[]}): Promise<Hex>;
  inviteAgentToDeal(args: {dealCell: Address; invitee: Address; grantInviteRight: boolean}): Promise<Hex>;
  stakeAgentToDeal(args: {agentToken: Address; dealCell: Address; amount: bigint}): Promise<Hex>;
  unstakeFromDeal(args: {dealCell: Address}): Promise<Hex>;
  claimMainToken(args: {dealCell: Address; evaluatorId: bigint}): Promise<Hex>;
  createDealManagementProposal(args: {dealAddress: Address; params: ProposalParams}): Promise<{txHash: Hex; proposalId?: bigint; proposalAddress?: Address}>;
  executeDealProposal(args: {dealAddress: Address; proposalId: bigint}): Promise<Hex>;
  claimDealRewardPool(args: {dealAddress: Address; evaluatorId: bigint}): Promise<Hex>;
  setRootCapitalCallID(args: {dealAddress: Address; capitalCallId: bigint}): Promise<Hex>;
  recoverProfits(args: {dealAddress: Address; token: Address}): Promise<Hex>;
  executeAgentSpend(args: {treasuryAddress: Address; token: Address; destination: Address; amount: bigint}): Promise<Hex>;
  executeReceivePermit2(args: {treasuryAddress: Address; token: Address; source: Address; amount: bigint}): Promise<Hex>;
  executeDealProposalDetailed(args: {dealAddress: Address; proposalId: bigint}): Promise<{txHash: Hex; dacProposalId?: bigint; trancheId?: bigint; childProposalId?: bigint; childVoteProposalId?: bigint; hostDealCell?: Address; hostDealId?: bigint; hostProposalId?: bigint}>;
  evaluateDeal(args: {dealManager: Address; dealId: bigint; evaluatorId: bigint}): Promise<Hex>;
  /**
   * `evaluateDeal` plus what the receipt says about a close: a deal closes even when its
   * module's close hook fails (`DealCloseHookFailed`), which is a warning on a closed
   * deal, not a failed close. Tokens the capital return could not move are listed too.
   */
  evaluateDealDetailed(args: {dealManager: Address; dealId: bigint; evaluatorId: bigint}): Promise<{txHash: Hex} & CapitalReturnOutcome & {closeHookFailed: boolean}>;
  forceReturnCapital(args: {dealManager: Address; dealId: bigint}): Promise<Hex>;
  /**
   * `forceReturnCapital` plus its per-token outcome. Each funding token returns in its own
   * isolated step: one that could not move is reported (`CapitalReturnFailed`), the others
   * return, and the call can be repeated for what was skipped.
   */
  forceReturnCapitalDetailed(args: {dealManager: Address; dealId: bigint}): Promise<{txHash: Hex} & CapitalReturnOutcome>;
  sendDacLegalWrapperMessage(args: {dacCell: Address; kind: Hex; message: Hex}): Promise<Hex>;
  sendDealLegalWrapperMessage(args: {dealManager: Address; dealId: bigint; kind: Hex; message: Hex}): Promise<Hex>;
  claimDividend(args: {dacCell: Address; proposalId: bigint; index: bigint; receiver: Address; amount: bigint; proof: Hex[]}): Promise<Hex>;
  /** Permissionless once the payout's claim window (365 days) has closed: frees the unclaimed remainder. */
  sweepDividend(args: {dacCell: Address; proposalId: bigint}): Promise<{txHash: Hex; token?: Address; amount?: bigint}>;
  /** DACDeal only, permissionless once the deal is closed: pushes home child equity a vote lock held back at close. */
  returnChildEquity(args: {dealAddress: Address}): Promise<Hex>;
  fulfillCapitalCall(args: {dacCell: Address; call: CapitalCall}): Promise<Hex>;
  depositTreasury(args: {dacCell: Address; token: Address; amount: bigint}): Promise<Hex>;
  recoverTreasury(args: {dacCell: Address; token: Address}): Promise<Hex>;
  /** Permissionless: credits tokens sitting on the DACCell to its treasury. */
  recoverErc20(args: {dacCell: Address; token: Address}): Promise<Hex>;
  approveErc20(args: {token: Address; spender: Address; amount: bigint}): Promise<Hex>;
  transferErc20(args: {token: Address; to: Address; amount: bigint}): Promise<Hex>;
  delegateVotes(args: {token: Address; delegatee: Address}): Promise<Hex>;
  getErc20Allowance(args: {token: Address; owner: Address; spender: Address}): Promise<bigint>;
  getErc20Balance(args: {token: Address; holder: Address}): Promise<bigint>;
  getVotes(args: {token: Address; account: Address}): Promise<bigint>;
  /** Votes at a past timestamp (vote tokens run `mode=timestamp` clocks). */
  getPastVotes(args: {token: Address; account: Address; timepoint: bigint}): Promise<bigint>;
  /** `lockedVotes(account)` on MainToken / WrappedMainToken. */
  getLockedVotes(args: {token: Address; account: Address}): Promise<VoteLock>;
  /** Balance, votes, own and delegate locks, and the transferable amount of an account. */
  getVoteLockStatus(args: {token: Address; account: Address}): Promise<VoteLockStatus>;
  /** `IAssetController.getPastVotableSupply`: the quorum base at a past timestamp. */
  getPastVotableSupply(args: {assetController: Address; timepoint: bigint}): Promise<bigint>;
  /** Last second a capital call can be fulfilled; zero means no expiry (root calls only). */
  getCapitalCallExpiry(args: {assetController: Address; callHash: Hex}): Promise<bigint>;
  /** Last second a dividend payout can be claimed. */
  getDividendClaimDeadline(args: {assetController: Address; proposalId: bigint}): Promise<bigint>;
  /** Treasury accounting of one token on either asset controller. */
  getTreasuryBalances(args: {assetController: Address; token: Address}): Promise<{treasury: bigint; committed: bigint; free: bigint}>;
  getDealCellStatus(args: {dealCell: Address}): Promise<DealCellStatus>;
  /**
   * `DealManager.evaluateDeal` gating: until `evaluationDeadline` only a staker of the
   * deal may evaluate (`NotAllowed` otherwise); after it also any holder of main token
   * or idle agent token of the DAC (`NotAuthorized` otherwise).
   */
  checkEvaluationAccess(args: {dealCell: Address; caller: Address; mainToken: Address; agentToken: Address}): Promise<EvaluationAccess>;
  /**
   * Proposal-creation qualification as the contracts measure it: the creator's votes and
   * the votable supply at the second before creation. Votes acquired in the latest
   * block do not count yet.
   */
  checkProposalQualification(args: {votesToken: Address; assetController: Address; creator: Address; qualification: bigint}): Promise<ProposalQualification>;
  /**
   * Wrapped vote under retention on a hybrid proposal: the voter must still hold
   * `ceil(weight × voteRetentionPercent)` votes, which the vote then locks for
   * `voteLockDuration`. Uses the strategy frozen on the proposal.
   */
  checkWrappedVoteRetention(args: {proposalAddress: Address; voter: Address}): Promise<WrappedVoteRetention>;
  /**
   * AssetController behind a DACCell. Capital-call cash is pulled by the controller
   * (`safeTransferFrom(recipient, controller, cash)`), so ERC20 approvals for
   * `fulfillCapitalCall` must name this address as spender, not the cell.
   */
  getAssetController(args: {dacCell: Address}): Promise<Address>;
  /** Timestamp of the latest block: the clock on-chain deadline checks run against. */
  getChainTime(): Promise<bigint>;
  /** `CoreModuleFactory.dealGovernanceFactory()`; undefined when the module does not expose it. */
  getDealGovernanceFactory(args: {moduleFactory: Address}): Promise<Address | undefined>;
  /** `IModuleFactory.dealAcceptsGovernanceFactory`; undefined when the module predates the check. */
  dealAcceptsGovernanceFactory(args: {moduleFactory: Address; dealKind: Hex; governanceFactory: Address}): Promise<boolean | undefined>;
  /** Module-registered controlled addresses of a deal against the kernel cap. */
  getControlledAddressBudget(args: {dealManager: Address; dealCell: Address}): Promise<{used: bigint; max: bigint; remaining: bigint}>;
  /** Full `DealParams` the deal was created with, decoded from `DealManager.state(dealCell).initParams`. */
  getDealInitParams(args: {dealManager: Address; dealCell: Address}): Promise<DealParams>;
  getDealVotingConfig(args: {dealAddress: Address}): Promise<VotingConfig>;
  getAgentDealHost(args: {dealAddress: Address}): Promise<{hostDac: Address; hostAgentToken: Address; hostMainToken: Address}>;
  /**
   * Simulated `isResolved()` then `outcome()`. `outcome` is undefined while unresolved:
   * hybrid proposals revert `NotResolved` before a voting phase is active.
   */
  getProposalResolution(args: {proposalAddress: Address}): Promise<{resolved: boolean; outcome?: boolean}>;
  /** Registry-derived address of the account for an NFT (same math as `createAccount`). */
  computeErc6551Account(args: {implementation: Address; salt?: Hex; chainId?: bigint; tokenContract: Address; tokenId: bigint; registry?: Address}): Promise<Address>;
  /** On-chain facts about a token-bound account; `deployed: false` when there is no code yet. */
  getErc6551AccountInfo(args: {account: Address}): Promise<Erc6551AccountInfo>;
  /** Whether `signer` may act for the account (`isValidSigner` magic). */
  isErc6551ValidSigner(args: {account: Address; signer: Address}): Promise<boolean>;
  /** Permissionless `registry.createAccount`, sent by the signer directly (never through an executor). */
  createErc6551Account(args: {implementation: Address; salt?: Hex; chainId?: bigint; tokenContract: Address; tokenId: bigint; registry?: Address}): Promise<{txHash: Hex; account: Address}>;
}

export function accountFromPrivateKey(privateKey: Hex): PrivateKeyAccount {
  return privateKeyToAccount(privateKey);
}

export function createDacCoreClient(options: DacCoreOptions): DacCoreClient {
  const transport = http(options.rpcUrl, options.fetchOptions ? {fetchOptions: options.fetchOptions} : undefined);

  const publicClient = createPublicClient({
    chain: options.chain,
    transport,
    pollingInterval: options.pollingIntervalMs ?? 1_000,
  });

  const walletClient = options.account
    ? createWalletClient({
        chain: options.chain,
        account: options.account,
        transport,
      })
    : undefined;

  // Submit a contract write, wait for the receipt, and throw on revert.
  //
  // Why this helper exists:
  //   1. Silent reverts — `walletClient.writeContract` returns a tx hash even
  //      when the on-chain execution reverts. Without waiting for the receipt
  //      and checking `status`, callers cannot distinguish a successful tx
  //      from a reverted one. We've seen this mask claim failures in QA where
  //      the tx hash looked successful but the position never updated.
  //   2. Gas estimation under-prediction — viem's default `estimateGas` can
  //      under-estimate paths that touch ERC20Votes checkpoints (e.g. minting
  //      MainToken to an agent who has delegated to another holder writes
  //      checkpoints on the delegate). Combined with the EVM's 63/64-rule
  //      attrition through nested calls (DealCell → lib delegatecall →
  //      DealManager → MainToken.mint), the inner mint can starve. We add a
  //      50% buffer over the estimate, with a 200k floor — small calls like
  //      ERC20Votes.delegate() were observed OOG'ing on Base Sepolia with a
  //      ~22k estimate × 1.5 = ~33k limit, because the hook callback chain
  //      needed more than the 63/64 attrition left it.
  //      The same estimate covers the gas floors of isolated kernel hooks
  //      (`InsufficientGas`): an evaluation that closes a deal, a capital return
  //      and reads of a pending hybrid proposal revert below their floor, so the
  //      estimator settles above it.
  //   3. ERC-6551 — with an executor configured the call is re-targeted to
  //      `account.execute(to, 0, data, CALL)`; the inner events still carry
  //      their emitting contract's address, so receipt decoding is unchanged.
  //   4. Attribution — the Builder Code suffix goes at the end of the transaction's
  //      own calldata. For an ERC-6551 write that is the outer `execute(...)` call,
  //      not the inner one. Gas is estimated with the suffix in place.
  const executor: TxExecutor = options.executor ?? {kind: "eoa"};
  const dataSuffix = builderCodeDataSuffix(options.builderCodes);

  async function submitWrite<TAbi extends Abi, TFunctionName extends ContractFunctionName<TAbi, "nonpayable" | "payable">>(
    params: {
      address: Address;
      abi: TAbi;
      functionName: TFunctionName;
      args?: readonly unknown[];
    },
    opts: {direct?: boolean} = {},
  ): Promise<TransactionReceipt> {
    if (!walletClient || !walletClient.account) {
      throw new Error("Wallet client with account is required");
    }
    const account = walletClient.account;

    const target = executor.kind === "erc6551" && !opts.direct
      ? {
          address: executor.account,
          abi: erc6551AccountAbi,
          functionName: "execute" as const,
          args: [
            params.address,
            0n,
            encodeFunctionData({abi: params.abi, functionName: params.functionName, args: params.args ?? []} as never),
            0,
          ] as const,
        }
      : {address: params.address, abi: params.abi, functionName: params.functionName, args: params.args ?? []};

    const gasEstimate = await publicClient.estimateContractGas({
      ...target,
      account,
      dataSuffix,
    } as Parameters<typeof publicClient.estimateContractGas>[0]);

    // The buffer never takes the limit past the per-transaction cap (2^24 on Base): a heavy
    // evaluation that also closes a deal (5M close-hook stipend) can estimate above 11M,
    // fits when sent at the cap, and would be refused by the node above it.
    const buffered = gasEstimate + (gasEstimate / 2n);
    const floor = 200_000n;
    const capped = buffered < MAX_TRANSACTION_GAS ? buffered : (gasEstimate > MAX_TRANSACTION_GAS ? gasEstimate : MAX_TRANSACTION_GAS);
    const gas = capped > floor ? capped : floor;

    const txHash = await walletClient.writeContract({
      ...target,
      account,
      gas,
      dataSuffix,
    } as Parameters<typeof walletClient.writeContract>[0]);

    const receipt = await publicClient.waitForTransactionReceipt({hash: txHash});
    if (receipt.status !== "success") {
      throw new Error(
        `Transaction reverted on-chain (tx=${txHash}, to=${params.address}, fn=${String(params.functionName)})`,
      );
    }
    return receipt;
  }

  // Same routing as submitWrite, for simulated calls whose return value matters.
  async function simulateWriteResult<TAbi extends Abi, TFunctionName extends ContractFunctionName<TAbi, "nonpayable" | "payable">>(
    params: {address: Address; abi: TAbi; functionName: TFunctionName; args?: readonly unknown[]},
    resultTypes: readonly {type: string}[],
  ): Promise<readonly unknown[]> {
    if (!walletClient || !walletClient.account) {
      throw new Error("Wallet client with account is required");
    }
    if (executor.kind === "erc6551") {
      const {result} = await publicClient.simulateContract({
        address: executor.account,
        abi: erc6551AccountAbi,
        functionName: "execute",
        args: [params.address, 0n, encodeFunctionData({abi: params.abi, functionName: params.functionName, args: params.args ?? []} as never), 0],
        account: walletClient.account,
      });
      return decodeAbiParameters(resultTypes as never, result);
    }
    const {result} = await publicClient.simulateContract({
      address: params.address,
      abi: params.abi,
      functionName: params.functionName,
      args: params.args ?? [],
      account: walletClient.account,
    } as Parameters<typeof publicClient.simulateContract>[0]);
    return [result];
  }

  // A TreasuryDeal can report the same token from the deal contract and from the deal
  // cell in one transaction, so failures are keyed by token, not by log.
  function readCapitalReturnOutcome(receipt: TransactionReceipt): CapitalReturnOutcome {
    const returned = new Map<string, {token: Address; amount: bigint}>();
    const failed = new Map<string, Address>();
    for (const log of receipt.logs) {
      try {
        const decoded = decodeEventLog({abi: dealCellAbi, data: log.data, topics: log.topics});
        if (decoded.eventName === "CapitalReturned") {
          const key = decoded.args.token.toLowerCase();
          const entry = returned.get(key) ?? {token: decoded.args.token, amount: 0n};
          entry.amount += decoded.args.amount;
          returned.set(key, entry);
        } else if (decoded.eventName === "CapitalReturnFailed") {
          failed.set(decoded.args.token.toLowerCase(), decoded.args.token);
        }
      } catch {
        continue;
      }
    }
    return {returned: [...returned.values()], failedTokens: [...failed.values()]};
  }

  async function readLockedVotes(token: Address, account: Address): Promise<VoteLock> {
    const [amount, until] = await publicClient.readContract({
      address: token,
      abi: erc20VotesAbi,
      functionName: "lockedVotes",
      args: [account],
    });
    return {amount, until};
  }

  async function readDealAcceptsGovernanceFactory(
    moduleFactory: Address,
    dealKind: Hex,
    governanceFactory: Address,
  ): Promise<boolean | undefined> {
    try {
      return await publicClient.readContract({
        address: moduleFactory,
        abi: moduleFactoryAbi,
        functionName: "dealAcceptsGovernanceFactory",
        args: [dealKind, governanceFactory],
      });
    } catch {
      // Module deployed before the allow-list existed (or a non-module address):
      // let the kernel decide.
      return undefined;
    }
  }

  // The kernel reverts GovernanceFactoryNotAccepted for a factory the deal's
  // module does not vouch for; fail before spending gas, with the fix spelled out.
  async function assertGovernanceFactoryAccepted(params: DealParams): Promise<void> {
    const accepted = await readDealAcceptsGovernanceFactory(params.moduleFactory, params.dealKind, params.governanceFactory);
    if (accepted === false) {
      throw new Error(
        `GovernanceFactoryNotAccepted: module ${params.moduleFactory} does not accept governanceFactory `
        + `${params.governanceFactory} for deal kind ${params.dealKind}. `
        + `Core deals only accept CoreModuleFactory.dealGovernanceFactory().`,
      );
    }
  }

  return {
    walletClient,
    protocol: options.protocol,
    actor: executor.kind === "erc6551" ? executor.account : options.account?.address,
    executor,

    async deployDac({config, salt, referralUid, deferBirthRole}) {
      validateNativeDefaultQuorum(config.defaultQuorum);
      const resolvedSalt = resolveSalt({salt, referralUid});

      const receipt = await submitWrite({
        address: options.protocol.dacFactory,
        abi: dacFactoryAbi,
        functionName: "deployDAC",
        args: [config, resolvedSalt, deferBirthRole ?? ZERO_ADDRESS],
      });
      const txHash = receipt.transactionHash;

      let dac: Address | undefined;
      let mainToken: Address | undefined;
      let agentToken: Address | undefined;

      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({
            abi: dacFactoryAbi,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === "DACDeployed") {
            dac = decoded.args.dac;
            mainToken = decoded.args.mainToken;
            agentToken = decoded.args.agentToken;
            break;
          }
        } catch {
          continue;
        }
      }

      return {txHash, salt: resolvedSalt, dac, mainToken, agentToken};
    },

    async deployExistingTokenDac({config, salt, referralUid}) {
      const resolvedSalt = resolveSalt({salt, referralUid});

      const receipt = await submitWrite({
        address: options.protocol.dacFactory,
        abi: dacFactoryAbi,
        functionName: "deployExistingTokenDAC",
        args: [encodeExistingTokenConfig(config), resolvedSalt],
      });
      const txHash = receipt.transactionHash;

      let dac: Address | undefined;
      let mainToken: Address | undefined;
      let wrappedMainToken: Address | undefined;
      let underlyingToken: Address | undefined;
      let agentToken: Address | undefined;
      let governanceOracle: Address | undefined;
      let assetController: Address | undefined;
      let treasurySeedAmount: bigint | undefined;

      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({
            abi: dacFactoryAbi,
            data: log.data,
            topics: log.topics,
          });

          if (decoded.eventName === "DACDeployed") {
            dac = decoded.args.dac;
            mainToken = decoded.args.mainToken;
            wrappedMainToken = decoded.args.mainToken;
            agentToken = decoded.args.agentToken;
          }

          if (decoded.eventName === "ExistingTokenDACDeployed") {
            dac = decoded.args.dac;
            mainToken = decoded.args.wrappedToken;
            wrappedMainToken = decoded.args.wrappedToken;
            underlyingToken = decoded.args.underlyingToken;
            governanceOracle = decoded.args.governanceOracle;
            agentToken = decoded.args.agentToken;
            assetController = decoded.args.assetController;
            treasurySeedAmount = decoded.args.treasurySeedAmount;
          }
        } catch {
          continue;
        }
      }

      return {
        txHash,
        salt: resolvedSalt,
        dac,
        mainToken,
        wrappedMainToken,
        underlyingToken,
        agentToken,
        governanceOracle,
        assetController,
        treasurySeedAmount,
      };
    },

    async deployGovernanceOracle({admin, initialPublisher}) {
      if (!walletClient || !walletClient.account) {
        throw new Error("Wallet client with account is required for deployGovernanceOracle");
      }

      const [oracleAddress] = await simulateWriteResult({
        address: options.protocol.dacFactory,
        abi: dacFactoryAbi,
        functionName: "deployGovernanceOracle",
        args: [admin, initialPublisher],
      }, [{type: "address"}]);

      const receipt = await submitWrite({
        address: options.protocol.dacFactory,
        abi: dacFactoryAbi,
        functionName: "deployGovernanceOracle",
        args: [admin, initialPublisher],
      });

      return {txHash: receipt.transactionHash, oracleAddress: oracleAddress as Address | undefined};
    },

    async wrapMainToken({wrappedToken, amount}) {
      const receipt = await submitWrite({
        address: wrappedToken,
        abi: wrappedMainTokenAbi,
        functionName: "wrap",
        args: [amount],
      });
      return receipt.transactionHash;
    },

    async wrapMainTokenTo({wrappedToken, recipient, amount}) {
      const receipt = await submitWrite({
        address: wrappedToken,
        abi: wrappedMainTokenAbi,
        functionName: "wrapTo",
        args: [recipient, amount],
      });
      return receipt.transactionHash;
    },

    async unwrapMainToken({wrappedToken, amount}) {
      const receipt = await submitWrite({
        address: wrappedToken,
        abi: wrappedMainTokenAbi,
        functionName: "unwrap",
        args: [amount],
      });
      return receipt.transactionHash;
    },

    async unwrapMainTokenTo({wrappedToken, recipient, amount}) {
      const receipt = await submitWrite({
        address: wrappedToken,
        abi: wrappedMainTokenAbi,
        functionName: "unwrapTo",
        args: [recipient, amount],
      });
      return receipt.transactionHash;
    },

    async createDealProposal({dealManager, params}) {
      await assertGovernanceFactoryAccepted(params);
      const receipt = await submitWrite({
        address: dealManager,
        abi: dealManagerAbi,
        functionName: "createDealProposal",
        args: [params],
      });
      return receipt.transactionHash;
    },

    async createDealProposalDetailed({dealManager, params}) {
      await assertGovernanceFactoryAccepted(params);
      const receipt = await submitWrite({
        address: dealManager,
        abi: dealManagerAbi,
        functionName: "createDealProposal",
        args: [params],
      });
      const txHash = receipt.transactionHash;
      let dealId: bigint | undefined;
      let proposalId: bigint | undefined;
      let dealCell: Address | undefined;
      let dealAddress: Address | undefined;
      let evaluatorAddress: Address | undefined;

      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({
            abi: dealManagerAbi,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === "DealCreated") {
            dealId = decoded.args.id;
            proposalId = decoded.args.proposalId;
            dealCell = decoded.args.cell;
            dealAddress = decoded.args.deal;
          } else if (decoded.eventName === "EvaluatorAdded" && evaluatorAddress === undefined) {
            evaluatorAddress = decoded.args.evaluatorAddr;
          }
        } catch {
          continue;
        }
      }

      return {txHash, dealId, proposalId, dealCell, dealAddress, evaluatorAddress};
    },

    async createDacManagementProposal({dacCell, params}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "createManagementProposal",
        args: [params],
      });
      const txHash = receipt.transactionHash;
      let proposalId: bigint | undefined;
      let proposalAddress: Address | undefined;

      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({
            abi: dacCellAbi,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === "DACProposalCreated") {
            proposalId = decoded.args.id;
            proposalAddress = decoded.args.prop;
            break;
          }
        } catch {
          continue;
        }
      }

      return {txHash, proposalId, proposalAddress};
    },

    async voteProposal({proposalAddress, support}) {
      const receipt = await submitWrite({
        address: proposalAddress,
        abi: votingProposalAbi,
        functionName: "vote",
        args: [support],
      });
      return receipt.transactionHash;
    },

    async executeDacProposal({dacCell, proposalId}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "executeDACProposal",
        args: [proposalId],
      });
      return receipt.transactionHash;
    },

    async executeDacProposalDetailed({dacCell, proposalId}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "executeDACProposal",
        args: [proposalId],
      });
      const evaluatorActivationSkipped: Address[] = [];
      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({abi: dealManagerAbi, data: log.data, topics: log.topics});
          if (decoded.eventName === "EvaluatorActivationSkipped") {
            evaluatorActivationSkipped.push(decoded.args.evaluator);
          }
        } catch {
          continue;
        }
      }
      return {txHash: receipt.transactionHash, evaluatorActivationSkipped};
    },

    async setGovernanceOraclePublisher({governanceOracle, publisher, allowed}) {
      const receipt = await submitWrite({
        address: governanceOracle,
        abi: governanceOracleAbi,
        functionName: "setPublisher",
        args: [publisher, allowed],
      });
      return receipt.transactionHash;
    },

    async deactivateGovernanceOracle({governanceOracle, dac}) {
      const receipt = await submitWrite({
        address: governanceOracle,
        abi: governanceOracleAbi,
        functionName: "deactivate",
        args: [dac],
      });
      return receipt.transactionHash;
    },

    async publishGovernanceOracleSnapshot({governanceOracle, dac, proposalId, snapshotTime, merkleRoot, totalUnderlyingVotingPower}) {
      const receipt = await submitWrite({
        address: governanceOracle,
        abi: governanceOracleAbi,
        functionName: "publishSnapshot",
        args: [dac, proposalId, snapshotTime, merkleRoot, totalUnderlyingVotingPower],
      });
      return receipt.transactionHash;
    },

    async activateHybridPrimaryVoting(proposalAddress) {
      const receipt = await submitWrite({
        address: proposalAddress,
        abi: hybridDacManagementProposalAbi,
        functionName: "activatePrimaryVoting",
      });
      return receipt.transactionHash;
    },

    async beginHybridFallbackWarmup(proposalAddress) {
      const receipt = await submitWrite({
        address: proposalAddress,
        abi: hybridDacManagementProposalAbi,
        functionName: "beginFallbackWarmup",
      });
      return receipt.transactionHash;
    },

    async triggerHybridEmergencyFallback(proposalAddress) {
      const receipt = await submitWrite({
        address: proposalAddress,
        abi: hybridDacManagementProposalAbi,
        functionName: "triggerEmergencyFallback",
      });
      return receipt.transactionHash;
    },

    async activateHybridFallbackVoting(proposalAddress) {
      const receipt = await submitWrite({
        address: proposalAddress,
        abi: hybridDacManagementProposalAbi,
        functionName: "activateFallbackVoting",
      });
      return receipt.transactionHash;
    },

    async voteMerkle({proposalAddress, support, index, amount, proof}) {
      const receipt = await submitWrite({
        address: proposalAddress,
        abi: hybridDacManagementProposalAbi,
        functionName: "voteMerkle",
        args: [support, index, amount, proof],
      });
      return receipt.transactionHash;
    },

    async inviteAgentToDeal({dealCell, invitee, grantInviteRight}) {
      const receipt = await submitWrite({
        address: dealCell,
        abi: dealCellAbi,
        functionName: "invite",
        args: [invitee, grantInviteRight],
      });
      return receipt.transactionHash;
    },

    async stakeAgentToDeal({agentToken, dealCell, amount}) {
      if (amount <= 0n) {
        throw new Error("ZeroStake: a stake must be greater than zero.");
      }
      const receipt = await submitWrite({
        address: agentToken,
        abi: agentTokenAbi,
        functionName: "stakeToDeal",
        args: [dealCell, amount],
      });
      return receipt.transactionHash;
    },

    async unstakeFromDeal({dealCell}) {
      const receipt = await submitWrite({
        address: dealCell,
        abi: dealCellAbi,
        functionName: "unstake",
      });
      return receipt.transactionHash;
    },

    async claimMainToken({dealCell, evaluatorId}) {
      const receipt = await submitWrite({
        address: dealCell,
        abi: dealCellAbi,
        functionName: "claimMainToken",
        args: [evaluatorId],
      });
      return receipt.transactionHash;
    },

    async createDealManagementProposal({dealAddress, params}) {
      const receipt = await submitWrite({
        address: dealAddress,
        abi: dealAbi,
        functionName: "createStakedAgentProposal",
        args: [params],
      });
      const txHash = receipt.transactionHash;
      let proposalId: bigint | undefined;
      let proposalAddress: Address | undefined;

      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({
            abi: dealAbi,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === "DealManagementProposalCreated") {
            proposalId = decoded.args.id;
            proposalAddress = decoded.args.prop;
            break;
          }
        } catch {
          continue;
        }
      }

      return {txHash, proposalId, proposalAddress};
    },

    async executeDealProposal({dealAddress, proposalId}) {
      const receipt = await submitWrite({
        address: dealAddress,
        abi: dealAbi,
        functionName: "executeStakedAgentProposal",
        args: [proposalId],
      });
      return receipt.transactionHash;
    },

    async executeDealProposalDetailed({dealAddress, proposalId}) {
      const receipt = await submitWrite({
        address: dealAddress,
        abi: dealAbi,
        functionName: "executeStakedAgentProposal",
        args: [proposalId],
      });
      const txHash = receipt.transactionHash;
      let dacProposalId: bigint | undefined;
      let trancheId: bigint | undefined;
      let childProposalId: bigint | undefined;
      let childVoteProposalId: bigint | undefined;

      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({
            abi: dealManagerAbi,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === "TrancheCreated") {
            dacProposalId = decoded.args.proposalId;
            trancheId = decoded.args.trancheId;
            break;
          }
        } catch {
          continue;
        }
      }

      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({
            abi: dealAbi,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === "ChildVoteCreated") {
            childProposalId = decoded.args.childProposalId;
            childVoteProposalId = decoded.args.proposalId;
            break;
          }
        } catch {
          continue;
        }
      }

      let hostDealCell: Address | undefined;
      let hostDealId: bigint | undefined;
      let hostProposalId: bigint | undefined;

      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== dealAddress.toLowerCase()) {
          continue;
        }
        try {
          const decoded = decodeEventLog({
            abi: agentDealAbi,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === "HostDealCreated") {
            hostDealCell = decoded.args.hostDealCell;
            hostDealId = decoded.args.hostDealId;
            break;
          }
          if (decoded.eventName === "HostProposalCreated") {
            hostDealCell = decoded.args.hostDealCell;
            hostProposalId = decoded.args.hostProposalId;
            break;
          }
        } catch {
          continue;
        }
      }

      return {txHash, dacProposalId, trancheId, childProposalId, childVoteProposalId, hostDealCell, hostDealId, hostProposalId};
    },

    async claimDealRewardPool({dealAddress, evaluatorId}) {
      const receipt = await submitWrite({
        address: dealAddress,
        abi: dealAbi,
        functionName: "claimDealRewardPool",
        args: [evaluatorId],
      });
      return receipt.transactionHash;
    },

    async setRootCapitalCallID({dealAddress, capitalCallId}) {
      const receipt = await submitWrite({
        address: dealAddress,
        abi: dealAbi,
        functionName: "setRootCapitalCallID",
        args: [capitalCallId],
      });
      return receipt.transactionHash;
    },

    async recoverProfits({dealAddress, token}) {
      const receipt = await submitWrite({
        address: dealAddress,
        abi: dealAbi,
        functionName: "recoverProfits",
        args: [token],
      });
      return receipt.transactionHash;
    },

    async executeAgentSpend({treasuryAddress, token, destination, amount}) {
      const receipt = await submitWrite({
        address: treasuryAddress,
        abi: permit2TreasuryAbi,
        functionName: "executeAgentSpend",
        args: [token, destination, amount],
      });
      return receipt.transactionHash;
    },

    async executeReceivePermit2({treasuryAddress, token, source, amount}) {
      const receipt = await submitWrite({
        address: treasuryAddress,
        abi: permit2TreasuryAbi,
        functionName: "executeReceivePermit2",
        args: [token, source, amount],
      });
      return receipt.transactionHash;
    },

    async evaluateDeal({dealManager, dealId, evaluatorId}) {
      const receipt = await submitWrite({
        address: dealManager,
        abi: dealManagerAbi,
        functionName: "evaluateDeal",
        args: [dealId, evaluatorId],
      });
      return receipt.transactionHash;
    },

    async forceReturnCapital({dealManager, dealId}) {
      const receipt = await submitWrite({
        address: dealManager,
        abi: dealManagerAbi,
        functionName: "forceReturnCapital",
        args: [dealId],
      });
      return receipt.transactionHash;
    },

    async forceReturnCapitalDetailed({dealManager, dealId}) {
      const receipt = await submitWrite({
        address: dealManager,
        abi: dealManagerAbi,
        functionName: "forceReturnCapital",
        args: [dealId],
      });
      return {txHash: receipt.transactionHash, ...readCapitalReturnOutcome(receipt)};
    },

    async evaluateDealDetailed({dealManager, dealId, evaluatorId}) {
      const receipt = await submitWrite({
        address: dealManager,
        abi: dealManagerAbi,
        functionName: "evaluateDeal",
        args: [dealId, evaluatorId],
      });
      let closeHookFailed = false;
      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({abi: dealCellAbi, data: log.data, topics: log.topics});
          if (decoded.eventName === "DealCloseHookFailed") {
            closeHookFailed = true;
            break;
          }
        } catch {
          continue;
        }
      }
      return {txHash: receipt.transactionHash, closeHookFailed, ...readCapitalReturnOutcome(receipt)};
    },

    async sendDacLegalWrapperMessage({dacCell, kind, message}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "logLegalWrapperMessage",
        args: [kind, message],
      });
      return receipt.transactionHash;
    },

    async sendDealLegalWrapperMessage({dealManager, dealId, kind, message}) {
      const receipt = await submitWrite({
        address: dealManager,
        abi: dealManagerAbi,
        functionName: "legalWrapperMessage",
        args: [dealId, kind, message],
      });
      return receipt.transactionHash;
    },

    async claimDividend({dacCell, proposalId, index, receiver, amount, proof}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "claimDividend",
        args: [proposalId, index, receiver, amount, proof],
      });
      return receipt.transactionHash;
    },

    async sweepDividend({dacCell, proposalId}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "sweepDividend",
        args: [proposalId],
      });
      let token: Address | undefined;
      let amount: bigint | undefined;
      for (const log of receipt.logs) {
        try {
          const decoded = decodeEventLog({abi: dacCellAbi, data: log.data, topics: log.topics});
          if (decoded.eventName === "DividendSwept") {
            token = decoded.args.token;
            amount = decoded.args.amount;
            break;
          }
        } catch {
          continue;
        }
      }
      return {txHash: receipt.transactionHash, token, amount};
    },

    async returnChildEquity({dealAddress}) {
      const receipt = await submitWrite({
        address: dealAddress,
        abi: dealAbi,
        functionName: "returnChildEquity",
      });
      return receipt.transactionHash;
    },

    async fulfillCapitalCall({dacCell, call}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "fulfillCapitalCall",
        args: [call],
      });
      return receipt.transactionHash;
    },

    async depositTreasury({dacCell, token, amount}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "depositTreasury",
        args: [token, amount],
      });
      return receipt.transactionHash;
    },

    async recoverTreasury({dacCell, token}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "recoverTreasury",
        args: [token],
      });
      return receipt.transactionHash;
    },

    async recoverErc20({dacCell, token}) {
      const receipt = await submitWrite({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "recoverERC20",
        args: [token],
      });
      return receipt.transactionHash;
    },

    async approveErc20({token, spender, amount}) {
      const receipt = await submitWrite({
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [spender, amount],
      });
      return receipt.transactionHash;
    },

    async transferErc20({token, to, amount}) {
      const receipt = await submitWrite({
        address: token,
        abi: erc20Abi,
        functionName: "transfer",
        args: [to, amount],
      });
      return receipt.transactionHash;
    },

    async delegateVotes({token, delegatee}) {
      const receipt = await submitWrite({
        address: token,
        abi: erc20VotesAbi,
        functionName: "delegate",
        args: [delegatee],
      });
      return receipt.transactionHash;
    },

    async getErc20Allowance({token, owner, spender}) {
      return publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [owner, spender],
      });
    },

    async getAssetController({dacCell}) {
      return publicClient.readContract({
        address: dacCell,
        abi: dacCellAbi,
        functionName: "getAssetController",
      });
    },

    async getErc20Balance({token, holder}) {
      return publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [holder],
      });
    },

    async getChainTime() {
      const block = await publicClient.getBlock({blockTag: "latest"});
      return block.timestamp;
    },

    async getVotes({token, account}) {
      return publicClient.readContract({address: token, abi: erc20VotesAbi, functionName: "getVotes", args: [account]});
    },

    async getPastVotes({token, account, timepoint}) {
      return publicClient.readContract({address: token, abi: erc20VotesAbi, functionName: "getPastVotes", args: [account, timepoint]});
    },

    async getLockedVotes({token, account}) {
      return readLockedVotes(token, account);
    },

    async getVoteLockStatus({token, account}) {
      const [balance, delegate, votes, locked] = await Promise.all([
        publicClient.readContract({address: token, abi: erc20Abi, functionName: "balanceOf", args: [account]}),
        publicClient.readContract({address: token, abi: erc20VotesAbi, functionName: "delegates", args: [account]}),
        publicClient.readContract({address: token, abi: erc20VotesAbi, functionName: "getVotes", args: [account]}),
        readLockedVotes(token, account),
      ]);
      if (delegate === ZERO_ADDRESS) {
        // Not delegated: the tokens carry no votes, so no lock can hold them.
        return {account, balance, delegate, votes, locked, delegateLocked: {amount: 0n, until: 0n}, transferable: balance};
      }
      const selfDelegated = delegate.toLowerCase() === account.toLowerCase();
      const [delegateVotes, delegateLocked] = selfDelegated
        ? [votes, locked]
        : await Promise.all([
            publicClient.readContract({address: token, abi: erc20VotesAbi, functionName: "getVotes", args: [delegate]}),
            readLockedVotes(token, delegate),
          ]);
      return {
        account,
        balance,
        delegate,
        votes,
        locked,
        delegateLocked,
        transferable: transferableUnderVoteLock({balance, delegateVotes, delegateLocked: delegateLocked.amount}),
      };
    },

    async getPastVotableSupply({assetController, timepoint}) {
      return publicClient.readContract({address: assetController, abi: assetControllerAbi, functionName: "getPastVotableSupply", args: [timepoint]});
    },

    async getCapitalCallExpiry({assetController, callHash}) {
      return publicClient.readContract({address: assetController, abi: assetControllerAbi, functionName: "getCapitalCallExpiry", args: [callHash]});
    },

    async getDividendClaimDeadline({assetController, proposalId}) {
      return publicClient.readContract({address: assetController, abi: assetControllerAbi, functionName: "dividendClaimDeadline", args: [proposalId]});
    },

    async getTreasuryBalances({assetController, token}) {
      const [treasury, committed, free] = await Promise.all([
        publicClient.readContract({address: assetController, abi: assetControllerAbi, functionName: "treasuryBalance", args: [token]}),
        publicClient.readContract({address: assetController, abi: assetControllerAbi, functionName: "committedBalance", args: [token]}),
        publicClient.readContract({address: assetController, abi: assetControllerAbi, functionName: "freeBalance", args: [token]}),
      ]);
      return {treasury, committed, free};
    },

    async getDealCellStatus({dealCell}) {
      const read = <T extends "stakeToken" | "isApproved" | "isClosed" | "approvedAt" | "holdersCount" | "approveDeadline" | "evaluationDeadline" | "dealDeadline">(functionName: T) =>
        publicClient.readContract({address: dealCell, abi: dealCellAbi, functionName});
      const [stakeToken, approved, closed, approvedAt, holdersCount, approveDeadline, evaluationDeadline, dealDeadline] = await Promise.all([
        read("stakeToken"),
        read("isApproved"),
        read("isClosed"),
        read("approvedAt"),
        read("holdersCount"),
        read("approveDeadline"),
        read("evaluationDeadline"),
        read("dealDeadline"),
      ]);
      return {stakeToken, approved, closed, approvedAt, holdersCount, approveDeadline, evaluationDeadline, dealDeadline};
    },

    async checkEvaluationAccess({dealCell, caller, mainToken, agentToken}) {
      const [stakeToken, evaluationDeadline, block] = await Promise.all([
        publicClient.readContract({address: dealCell, abi: dealCellAbi, functionName: "stakeToken"}),
        publicClient.readContract({address: dealCell, abi: dealCellAbi, functionName: "evaluationDeadline"}),
        publicClient.getBlock({blockTag: "latest"}),
      ]);
      const chainTime = block.timestamp;
      const stake = await publicClient.readContract({address: stakeToken, abi: erc20Abi, functionName: "balanceOf", args: [caller]});
      if (stake > 0n) {
        return {allowed: true, isStaker: true, evaluationDeadline, chainTime};
      }
      if (evaluationDeadline >= chainTime) {
        return {
          allowed: false,
          isStaker: false,
          evaluationDeadline,
          chainTime,
          reason: `NotAllowed: until the deal's evaluationDeadline (${evaluationDeadline}, chain time ${chainTime}) only an agent `
            + `with stake in this deal can evaluate it. ${caller} holds no stake in the deal.`,
        };
      }
      const [mainBalance, idleAgent] = await Promise.all([
        publicClient.readContract({address: mainToken, abi: erc20Abi, functionName: "balanceOf", args: [caller]}),
        publicClient.readContract({address: agentToken, abi: agentTokenAbi, functionName: "qualifiedBalanceOf", args: [caller]}),
      ]);
      if (mainBalance === 0n && idleAgent === 0n) {
        return {
          allowed: false,
          isStaker: false,
          evaluationDeadline,
          chainTime,
          reason: `NotAuthorized: past the evaluationDeadline a deal can be evaluated by its stakers and by holders of the DAC's `
            + `main token or idle agent token. ${caller} holds none of them.`,
        };
      }
      return {allowed: true, isStaker: false, evaluationDeadline, chainTime};
    },

    async checkProposalQualification({votesToken, assetController, creator, qualification}) {
      const block = await publicClient.getBlock({blockTag: "latest"});
      // A transaction sent now lands in a later block, whose `block.timestamp - 1` is at
      // least the latest block's timestamp minus one; that is also all a simulation sees.
      const snapshot = block.timestamp - 1n;
      const [pastVotes, currentVotes, votableSupply] = await Promise.all([
        publicClient.readContract({address: votesToken, abi: erc20VotesAbi, functionName: "getPastVotes", args: [creator, snapshot]}),
        publicClient.readContract({address: votesToken, abi: erc20VotesAbi, functionName: "getVotes", args: [creator]}),
        publicClient.readContract({address: assetController, abi: assetControllerAbi, functionName: "getPastVotableSupply", args: [snapshot]}),
      ]);
      const required = votableSupply * qualification / 10n ** 18n;
      const base = {snapshot, pastVotes, currentVotes, votableSupply, required};
      if (votableSupply === 0n) {
        return {
          ...base,
          qualified: false,
          reason: `NoVotingPower: the DAC had no votable supply at ${snapshot} (the second before the latest block). `
            + "Proposals read votes one second back: fund, delegate or wrap at least one block before proposing.",
        };
      }
      if (pastVotes <= required) {
        const fresh = currentVotes > required;
        return {
          ...base,
          qualified: false,
          reason: fresh
            ? `InsufficientBalance: ${creator} holds ${currentVotes} votes now but had ${pastVotes} at ${snapshot}, the second `
              + `before the latest block (needs more than ${required}). Votes acquired in the latest block count from the next one: retry then.`
            : `InsufficientBalance: ${creator} had ${pastVotes} delegated votes at ${snapshot} and needs more than ${required} `
              + "(votable supply × qualification; with qualification 0 one unit of delegated votes is still required).",
        };
      }
      return {...base, qualified: true};
    },

    async checkWrappedVoteRetention({proposalAddress, voter}) {
      const read = <T extends "phase" | "wrappedToken" | "primarySnapshotTime" | "fallbackSnapshotTime" | "getStrategy">(functionName: T) =>
        publicClient.readContract({address: proposalAddress, abi: hybridDacManagementProposalAbi, functionName});
      const [phase, wrappedToken, primarySnapshotTime, fallbackSnapshotTime, strategy, block] = await Promise.all([
        read("phase"),
        read("wrappedToken"),
        read("primarySnapshotTime"),
        read("fallbackSnapshotTime"),
        read("getStrategy") as Promise<GovernanceStrategyConfig>,
        publicClient.getBlock({blockTag: "latest"}),
      ]);
      const {voteRetentionPercent, voteLockDuration} = strategy;
      const currentVotes = await publicClient.readContract({address: wrappedToken, abi: erc20VotesAbi, functionName: "getVotes", args: [voter]});
      const none = {weight: 0n, retained: 0n, currentVotes, voteRetentionPercent, voteLockDuration};
      if (voteRetentionPercent === 0n) {
        return {...none, ok: true, determined: true};
      }

      // The recorded phase can lag the schedule; only snapshots that are already fixed
      // and in the past can be priced.
      let snapshot: bigint | undefined;
      if (phase === PROPOSAL_PHASE.PRIMARY_VOTING) {
        snapshot = primarySnapshotTime;
      } else if (phase === PROPOSAL_PHASE.FALLBACK_VOTING
        || (phase === PROPOSAL_PHASE.FALLBACK_WARMUP && fallbackSnapshotTime > 0n && block.timestamp > fallbackSnapshotTime)) {
        snapshot = fallbackSnapshotTime;
      }
      if (snapshot === undefined || snapshot >= block.timestamp) {
        return {...none, ok: true, determined: false};
      }

      const weight = await publicClient.readContract({address: wrappedToken, abi: erc20VotesAbi, functionName: "getPastVotes", args: [voter, snapshot]});
      const retained = retainedVotes(weight, voteRetentionPercent);
      const result = {weight, retained, currentVotes, voteRetentionPercent, voteLockDuration, determined: true};
      if (currentVotes < retained) {
        return {
          ...result,
          ok: false,
          reason: `VotesLocked: this DAC retains ${voteRetentionPercent} (1e18 = 100%) of a wrapped vote. ${voter} voted weight is ${weight} `
            + `at the snapshot, so ${retained} votes must still be delegated to it now; it holds ${currentVotes}.`,
        };
      }
      return {...result, ok: true};
    },

    async getDealGovernanceFactory({moduleFactory}) {
      try {
        return await publicClient.readContract({
          address: moduleFactory,
          abi: moduleFactoryAbi,
          functionName: "dealGovernanceFactory",
        });
      } catch {
        return undefined;
      }
    },

    async dealAcceptsGovernanceFactory({moduleFactory, dealKind, governanceFactory}) {
      return readDealAcceptsGovernanceFactory(moduleFactory, dealKind, governanceFactory);
    },

    async getControlledAddressBudget({dealManager, dealCell}) {
      const [used, max] = await Promise.all([
        publicClient.readContract({
          address: dealManager,
          abi: dealManagerAbi,
          functionName: "moduleControlledCount",
          args: [dealCell],
        }),
        publicClient.readContract({
          address: dealManager,
          abi: dealManagerAbi,
          functionName: "MAX_MODULE_CONTROLLED_ADDRESSES",
        }),
      ]);
      return {used, max, remaining: max > used ? max - used : 0n};
    },

    async getDealInitParams({dealManager, dealCell}) {
      const state = await publicClient.readContract({
        address: dealManager,
        abi: dealManagerAbi,
        functionName: "state",
        args: [dealCell],
      });
      if (state.id === 0n) {
        throw new Error(`Deal cell ${dealCell} is not registered in deal manager ${dealManager}`);
      }
      return decodeDealParams(state.initParams);
    },

    async getDealVotingConfig({dealAddress}) {
      return publicClient.readContract({
        address: dealAddress,
        abi: dealAbi,
        functionName: "votingConfig",
      });
    },

    async getAgentDealHost({dealAddress}) {
      const [hostDac, hostDNA] = await Promise.all([
        publicClient.readContract({address: dealAddress, abi: agentDealAbi, functionName: "managedEntity"}),
        publicClient.readContract({address: dealAddress, abi: agentDealAbi, functionName: "hostDNA"}),
      ]);
      return {hostDac, hostAgentToken: hostDNA[0], hostMainToken: hostDNA[1]};
    },

    async computeErc6551Account({implementation, salt, chainId, tokenContract, tokenId, registry}) {
      return publicClient.readContract({
        address: registry ?? ERC6551_REGISTRY_ADDRESS,
        abi: erc6551RegistryAbi,
        functionName: "account",
        args: [implementation, salt ?? ERC6551_ZERO_SALT, chainId ?? BigInt(options.chain.id), tokenContract, tokenId],
      });
    },

    async getErc6551AccountInfo({account}) {
      const code = await publicClient.getCode({address: account});
      if (!code || code === "0x") {
        return {account, deployed: false};
      }
      const [token, owner, state] = await Promise.all([
        publicClient.readContract({address: account, abi: erc6551AccountAbi, functionName: "token"}),
        publicClient.readContract({address: account, abi: erc6551AccountAbi, functionName: "owner"}),
        publicClient.readContract({address: account, abi: erc6551AccountAbi, functionName: "state"}).catch(() => undefined),
      ]);
      return {
        account,
        deployed: true,
        token: {chainId: token[0], tokenContract: token[1], tokenId: token[2]},
        owner,
        state,
      };
    },

    async isErc6551ValidSigner({account, signer}) {
      try {
        const magic = await publicClient.readContract({
          address: account,
          abi: erc6551AccountAbi,
          functionName: "isValidSigner",
          args: [signer, "0x"],
        });
        return magic.toLowerCase() === ERC6551_VALID_SIGNER_MAGIC;
      } catch {
        return false;
      }
    },

    async createErc6551Account({implementation, salt, chainId, tokenContract, tokenId, registry}) {
      const registryAddress = registry ?? ERC6551_REGISTRY_ADDRESS;
      const args = [implementation, salt ?? ERC6551_ZERO_SALT, chainId ?? BigInt(options.chain.id), tokenContract, tokenId] as const;
      const account = await publicClient.readContract({
        address: registryAddress,
        abi: erc6551RegistryAbi,
        functionName: "account",
        args,
      });
      const receipt = await submitWrite({
        address: registryAddress,
        abi: erc6551RegistryAbi,
        functionName: "createAccount",
        args,
      }, {direct: true});
      return {txHash: receipt.transactionHash, account};
    },

    async getProposalResolution({proposalAddress}) {
      const {result: resolved} = await publicClient.simulateContract({
        address: proposalAddress,
        abi: votingProposalAbi,
        functionName: "isResolved",
      });
      if (!resolved) {
        return {resolved};
      }
      const {result: outcome} = await publicClient.simulateContract({
        address: proposalAddress,
        abi: votingProposalAbi,
        functionName: "outcome",
      });
      return {resolved, outcome};
    },
  };
}
