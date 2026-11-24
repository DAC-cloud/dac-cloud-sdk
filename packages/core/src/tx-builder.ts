import {encodeFunctionData, type Address, type Hex} from "viem";
import type {ProtocolManifest} from "@dac-cloud/manifests";
import {ERC6551_REGISTRY_ADDRESS, ERC6551_ZERO_SALT, wrapCallForExecutor, type Erc6551Call, type TxExecutor} from "./erc6551";
import {resolveSalt} from "./salt";
import {
  agentTokenAbi,
  dacFactoryAbi,
  dacCellAbi,
  dealAbi,
  dealCellAbi,
  dealManagerAbi,
  erc20Abi,
  erc20VotesAbi,
  erc6551RegistryAbi,
  governanceOracleAbi,
  hybridDacManagementProposalAbi,
  permit2TreasuryAbi,
  votingProposalAbi,
  wrappedMainTokenAbi,
} from "./abi";
import {appendDataSuffix, builderCodeDataSuffix, type BuilderCodesOption} from "./attribution";
import {encodeExistingTokenConfig} from "./encoding";
import {validateNativeDefaultQuorum} from "./validation";
import type {
  CapitalCall,
  DACConfig,
  DealParams,
  ExistingTokenDacConfig,
  ProposalParams,
  TransactionRequest,
} from "./types";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

/**
 * Gas limit suggested for a capital return (`forceReturnCapital`): each funding token's
 * turn is guaranteed 1M gas and the call reverts `InsufficientGas` below it; unused gas
 * is refunded.
 */
export const HOOKED_CALL_GAS_LIMIT = 3_000_000n;

/**
 * Gas limit suggested for `evaluateDeal`. An evaluation that closes the deal must still
 * have the close hook's 5M stipend available when it reaches the close and reverts
 * `InsufficientGas` otherwise; the rest covers the evaluation itself at an ordinary
 * holder count. A deal near its 100-holder cap with several slash/convert results needs
 * more: estimate (up to the 2^24 transaction cap on Base). Unused gas is refunded.
 */
export const EVALUATION_GAS_LIMIT = 8_000_000n;

/** Per-transaction gas cap on Base (2^24, EIP-7825). `submitWrite` never sets a buffered limit above it. */
export const MAX_TRANSACTION_GAS = 16_777_216n;

export interface DacTxBuilderOptions {
  chainId: number;
  /** The signer: the NFT owner when an ERC-6551 executor is set. */
  fromAddress: Address;
  protocol: ProtocolManifest;
  /** With an ERC-6551 executor every request targets `account.execute(...)`. */
  executor?: TxExecutor;
  /**
   * Base Builder Codes (ERC-8021) appended to the `data` of every request. Default: DAC
   * Cloud's own code. Pass `[yourCode, DAC_CLOUD_BUILDER_CODE]` to attribute your app as
   * well, or `false` for no suffix. The suffix counts when `data` is sent as a
   * transaction's calldata as it is; a wallet that wraps the request in a call of its
   * own (a Safe, an ERC-4337 account) has to append a suffix to what it sends.
   */
  builderCodes?: BuilderCodesOption;
}

export interface DacTransactionBuilder {
  /** Address the protocol sees as msg.sender (the ERC-6551 account, or `fromAddress`). */
  actor: Address;
  executor: TxExecutor;
  deployDac(args: {config: DACConfig; salt?: Hex; referralUid?: string; deferBirthRole?: Address}): TransactionRequest;
  deployExistingTokenDac(args: {config: ExistingTokenDacConfig; salt?: Hex; referralUid?: string}): TransactionRequest;
  deployGovernanceOracle(args: {admin: Address; initialPublisher: Address}): TransactionRequest;
  wrapMainToken(args: {wrappedToken: Address; amount: bigint}): TransactionRequest;
  wrapMainTokenTo(args: {wrappedToken: Address; recipient: Address; amount: bigint}): TransactionRequest;
  unwrapMainToken(args: {wrappedToken: Address; amount: bigint}): TransactionRequest;
  unwrapMainTokenTo(args: {wrappedToken: Address; recipient: Address; amount: bigint}): TransactionRequest;
  createDealProposal(args: {dealManager: Address; params: DealParams}): TransactionRequest;
  createDacManagementProposal(args: {dacCell: Address; params: ProposalParams}): TransactionRequest;
  voteProposal(args: {proposalAddress: Address; support: boolean}): TransactionRequest;
  executeDacProposal(args: {dacCell: Address; proposalId: bigint}): TransactionRequest;
  setGovernanceOraclePublisher(args: {governanceOracle: Address; publisher: Address; allowed: boolean}): TransactionRequest;
  deactivateGovernanceOracle(args: {governanceOracle: Address; dac: Address}): TransactionRequest;
  publishGovernanceOracleSnapshot(args: {governanceOracle: Address; dac: Address; proposalId: bigint; snapshotTime: bigint; merkleRoot: Hex; totalUnderlyingVotingPower: bigint}): TransactionRequest;
  activateHybridPrimaryVoting(proposalAddress: Address): TransactionRequest;
  beginHybridFallbackWarmup(proposalAddress: Address): TransactionRequest;
  triggerHybridEmergencyFallback(proposalAddress: Address): TransactionRequest;
  activateHybridFallbackVoting(proposalAddress: Address): TransactionRequest;
  voteWrapped(args: {proposalAddress: Address; support: boolean}): TransactionRequest;
  voteMerkle(args: {proposalAddress: Address; support: boolean; index: bigint; amount: bigint; proof: Hex[]}): TransactionRequest;
  inviteAgentToDeal(args: {dealCell: Address; invitee: Address; grantInviteRight: boolean}): TransactionRequest;
  stakeAgentToDeal(args: {agentToken: Address; dealCell: Address; amount: bigint}): TransactionRequest;
  unstakeFromDeal(args: {dealCell: Address}): TransactionRequest;
  claimMainToken(args: {dealCell: Address; evaluatorId: bigint}): TransactionRequest;
  createDealManagementProposal(args: {dealAddress: Address; params: ProposalParams}): TransactionRequest;
  executeDealProposal(args: {dealAddress: Address; proposalId: bigint}): TransactionRequest;
  claimDealRewardPool(args: {dealAddress: Address; evaluatorId: bigint}): TransactionRequest;
  setRootCapitalCallID(args: {dealAddress: Address; capitalCallId: bigint}): TransactionRequest;
  recoverProfits(args: {dealAddress: Address; token: Address}): TransactionRequest;
  executeAgentSpend(args: {treasuryAddress: Address; token: Address; destination: Address; amount: bigint}): TransactionRequest;
  executeReceivePermit2(args: {treasuryAddress: Address; token: Address; source: Address; amount: bigint}): TransactionRequest;
  evaluateDeal(args: {dealManager: Address; dealId: bigint; evaluatorId: bigint}): TransactionRequest;
  forceReturnCapital(args: {dealManager: Address; dealId: bigint}): TransactionRequest;
  sendDacLegalWrapperMessage(args: {dacCell: Address; kind: Hex; message: Hex}): TransactionRequest;
  sendDealLegalWrapperMessage(args: {dealManager: Address; dealId: bigint; kind: Hex; message: Hex}): TransactionRequest;
  claimDividend(args: {dacCell: Address; proposalId: bigint; index: bigint; receiver: Address; amount: bigint; proof: Hex[]}): TransactionRequest;
  sweepDividend(args: {dacCell: Address; proposalId: bigint}): TransactionRequest;
  returnChildEquity(args: {dealAddress: Address}): TransactionRequest;
  fulfillCapitalCall(args: {dacCell: Address; call: CapitalCall}): TransactionRequest;
  depositTreasury(args: {dacCell: Address; token: Address; amount: bigint}): TransactionRequest;
  recoverTreasury(args: {dacCell: Address; token: Address}): TransactionRequest;
  recoverErc20(args: {dacCell: Address; token: Address}): TransactionRequest;
  approveErc20(args: {token: Address; spender: Address; amount: bigint}): TransactionRequest;
  transferErc20(args: {token: Address; to: Address; amount: bigint}): TransactionRequest;
  delegateVotes(args: {token: Address; delegatee: Address}): TransactionRequest;
  /**
   * Permissionless `registry.createAccount` for an NFT's token-bound account. Always a
   * direct call from the signer, never wrapped in an executor: the account it would go
   * through does not exist yet.
   */
  createErc6551Account(args: {implementation: Address; salt?: Hex; chainId?: bigint; tokenContract: Address; tokenId: bigint; registry?: Address}): TransactionRequest;
}

export function createDacTransactionBuilder(options: DacTxBuilderOptions): DacTransactionBuilder {
  const {chainId, fromAddress, protocol} = options;
  const executor: TxExecutor = options.executor ?? {kind: "eoa"};
  const dataSuffix = builderCodeDataSuffix(options.builderCodes);

  function tx(
    to: Address,
    abi: Parameters<typeof encodeFunctionData>[0]["abi"],
    functionName: string,
    args?: readonly unknown[],
    opts: {direct?: boolean} = {},
  ): TransactionRequest {
    const inner: Erc6551Call = {to, data: encodeFunctionData({abi, functionName, args: args as never})};
    const call = opts.direct ? inner : wrapCallForExecutor(executor, inner);
    return {
      to: call.to,
      from: fromAddress,
      data: appendDataSuffix(call.data, dataSuffix),
      value: call.value ?? 0n,
      chainId,
    };
  }

  return {
    actor: executor.kind === "erc6551" ? executor.account : fromAddress,
    executor,
    deployDac({config, salt, referralUid, deferBirthRole}) {
      validateNativeDefaultQuorum(config.defaultQuorum);
      const resolvedSalt = resolveSalt({salt, referralUid});
      return tx(protocol.dacFactory, dacFactoryAbi, "deployDAC", [config, resolvedSalt, deferBirthRole ?? ZERO_ADDRESS]);
    },

    deployExistingTokenDac({config, salt, referralUid}) {
      const resolvedSalt = resolveSalt({salt, referralUid});
      return tx(protocol.dacFactory, dacFactoryAbi, "deployExistingTokenDAC", [encodeExistingTokenConfig(config), resolvedSalt]);
    },

    deployGovernanceOracle({admin, initialPublisher}) {
      return tx(protocol.dacFactory, dacFactoryAbi, "deployGovernanceOracle", [admin, initialPublisher]);
    },

    wrapMainToken({wrappedToken, amount}) {
      return tx(wrappedToken, wrappedMainTokenAbi, "wrap", [amount]);
    },

    wrapMainTokenTo({wrappedToken, recipient, amount}) {
      return tx(wrappedToken, wrappedMainTokenAbi, "wrapTo", [recipient, amount]);
    },

    unwrapMainToken({wrappedToken, amount}) {
      return tx(wrappedToken, wrappedMainTokenAbi, "unwrap", [amount]);
    },

    unwrapMainTokenTo({wrappedToken, recipient, amount}) {
      return tx(wrappedToken, wrappedMainTokenAbi, "unwrapTo", [recipient, amount]);
    },

    createDealProposal({dealManager, params}) {
      return tx(dealManager, dealManagerAbi, "createDealProposal", [params]);
    },

    createDacManagementProposal({dacCell, params}) {
      return tx(dacCell, dacCellAbi, "createManagementProposal", [params]);
    },

    voteProposal({proposalAddress, support}) {
      return tx(proposalAddress, votingProposalAbi, "vote", [support]);
    },

    executeDacProposal({dacCell, proposalId}) {
      return tx(dacCell, dacCellAbi, "executeDACProposal", [proposalId]);
    },

    setGovernanceOraclePublisher({governanceOracle, publisher, allowed}) {
      return tx(governanceOracle, governanceOracleAbi, "setPublisher", [publisher, allowed]);
    },

    deactivateGovernanceOracle({governanceOracle, dac}) {
      return tx(governanceOracle, governanceOracleAbi, "deactivate", [dac]);
    },

    publishGovernanceOracleSnapshot({governanceOracle, dac, proposalId, snapshotTime, merkleRoot, totalUnderlyingVotingPower}) {
      return tx(governanceOracle, governanceOracleAbi, "publishSnapshot", [dac, proposalId, snapshotTime, merkleRoot, totalUnderlyingVotingPower]);
    },

    activateHybridPrimaryVoting(proposalAddress) {
      return tx(proposalAddress, hybridDacManagementProposalAbi, "activatePrimaryVoting");
    },

    beginHybridFallbackWarmup(proposalAddress) {
      return tx(proposalAddress, hybridDacManagementProposalAbi, "beginFallbackWarmup");
    },

    triggerHybridEmergencyFallback(proposalAddress) {
      return tx(proposalAddress, hybridDacManagementProposalAbi, "triggerEmergencyFallback");
    },

    activateHybridFallbackVoting(proposalAddress) {
      return tx(proposalAddress, hybridDacManagementProposalAbi, "activateFallbackVoting");
    },

    voteWrapped({proposalAddress, support}) {
      return tx(proposalAddress, hybridDacManagementProposalAbi, "voteWrapped", [support]);
    },

    voteMerkle({proposalAddress, support, index, amount, proof}) {
      return tx(proposalAddress, hybridDacManagementProposalAbi, "voteMerkle", [support, index, amount, proof]);
    },

    inviteAgentToDeal({dealCell, invitee, grantInviteRight}) {
      return tx(dealCell, dealCellAbi, "invite", [invitee, grantInviteRight]);
    },

    stakeAgentToDeal({agentToken, dealCell, amount}) {
      if (amount <= 0n) {
        throw new Error("ZeroStake: a stake must be greater than zero.");
      }
      return tx(agentToken, agentTokenAbi, "stakeToDeal", [dealCell, amount]);
    },

    unstakeFromDeal({dealCell}) {
      return tx(dealCell, dealCellAbi, "unstake");
    },

    claimMainToken({dealCell, evaluatorId}) {
      return tx(dealCell, dealCellAbi, "claimMainToken", [evaluatorId]);
    },

    createDealManagementProposal({dealAddress, params}) {
      return tx(dealAddress, dealAbi, "createStakedAgentProposal", [params]);
    },

    executeDealProposal({dealAddress, proposalId}) {
      return tx(dealAddress, dealAbi, "executeStakedAgentProposal", [proposalId]);
    },

    claimDealRewardPool({dealAddress, evaluatorId}) {
      return tx(dealAddress, dealAbi, "claimDealRewardPool", [evaluatorId]);
    },

    setRootCapitalCallID({dealAddress, capitalCallId}) {
      return tx(dealAddress, dealAbi, "setRootCapitalCallID", [capitalCallId]);
    },

    recoverProfits({dealAddress, token}) {
      return tx(dealAddress, dealAbi, "recoverProfits", [token]);
    },

    executeAgentSpend({treasuryAddress, token, destination, amount}) {
      return tx(treasuryAddress, permit2TreasuryAbi, "executeAgentSpend", [token, destination, amount]);
    },

    executeReceivePermit2({treasuryAddress, token, source, amount}) {
      return tx(treasuryAddress, permit2TreasuryAbi, "executeReceivePermit2", [token, source, amount]);
    },

    evaluateDeal({dealManager, dealId, evaluatorId}) {
      return {...tx(dealManager, dealManagerAbi, "evaluateDeal", [dealId, evaluatorId]), gas: EVALUATION_GAS_LIMIT};
    },

    forceReturnCapital({dealManager, dealId}) {
      return {...tx(dealManager, dealManagerAbi, "forceReturnCapital", [dealId]), gas: HOOKED_CALL_GAS_LIMIT};
    },

    sendDacLegalWrapperMessage({dacCell, kind, message}) {
      return tx(dacCell, dacCellAbi, "logLegalWrapperMessage", [kind, message]);
    },

    sendDealLegalWrapperMessage({dealManager, dealId, kind, message}) {
      return tx(dealManager, dealManagerAbi, "legalWrapperMessage", [dealId, kind, message]);
    },

    claimDividend({dacCell, proposalId, index, receiver, amount, proof}) {
      return tx(dacCell, dacCellAbi, "claimDividend", [proposalId, index, receiver, amount, proof]);
    },

    sweepDividend({dacCell, proposalId}) {
      return tx(dacCell, dacCellAbi, "sweepDividend", [proposalId]);
    },

    returnChildEquity({dealAddress}) {
      return tx(dealAddress, dealAbi, "returnChildEquity");
    },

    fulfillCapitalCall({dacCell, call}) {
      return tx(dacCell, dacCellAbi, "fulfillCapitalCall", [call]);
    },

    depositTreasury({dacCell, token, amount}) {
      return tx(dacCell, dacCellAbi, "depositTreasury", [token, amount]);
    },

    recoverTreasury({dacCell, token}) {
      return tx(dacCell, dacCellAbi, "recoverTreasury", [token]);
    },

    recoverErc20({dacCell, token}) {
      return tx(dacCell, dacCellAbi, "recoverERC20", [token]);
    },

    approveErc20({token, spender, amount}) {
      return tx(token, erc20Abi, "approve", [spender, amount]);
    },

    transferErc20({token, to, amount}) {
      return tx(token, erc20Abi, "transfer", [to, amount]);
    },

    delegateVotes({token, delegatee}) {
      return tx(token, erc20VotesAbi, "delegate", [delegatee]);
    },

    createErc6551Account({implementation, salt, chainId: accountChainId, tokenContract, tokenId, registry}) {
      return tx(
        registry ?? ERC6551_REGISTRY_ADDRESS,
        erc6551RegistryAbi,
        "createAccount",
        [implementation, salt ?? ERC6551_ZERO_SALT, accountChainId ?? BigInt(chainId), tokenContract, tokenId],
        {direct: true},
      );
    },
  };
}
