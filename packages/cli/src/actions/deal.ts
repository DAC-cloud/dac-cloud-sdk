import {resolve as resolvePath} from "node:path";
import {
  CORE_DEAL_KIND,
  coreModule,
  DEAL_PROPOSAL_TYPE,
  formatViemError,
  buildEnableDealChallengeRightProposal,
  buildStrikeOutAgentProposal,
  buildUpdateDealVotingConfigProposal,
  normalizePercentInput,
  type DealParams,
  type ProposalParams,
} from "@dac-cloud/core";
import {type Command} from "commander";
import {encodeAbiParameters, numberToHex, type Address, type Hex} from "viem";
import {z} from "zod";
import {
  asAddress,
  asBytes4,
  asBytes32,
  dacAddressFromCompositeId,
  parseBoolText,
  resolveDacRecordOrThrow,
  resolveDealIdOrThrow,
  resolveDealProposalByNumericIdOrThrow,
  resolveDealRecordOrThrow,
  resolvePage,
  viewProposalByIdOrThrow,
} from "./shared";
import {parseDealFile} from "./deal-params";
import {
  listKnownModuleDealProposalTypes,
  resolveKernelDealProposalHook,
  resolveDealProposalType,
} from "../modules/registry";
import {addCommandHelp, applyOptions} from "../cli/options";
import type {OptionResolver} from "../runtime/config";
import {makeCoreContext, makeDryRunContext, makeIndexer, makeReadOnlyCoreContext} from "../runtime/chain";
import {printJson, readJsonFile} from "../runtime/io";

function isDryRun(resolver: OptionResolver): boolean {
  return resolver.resolveBoolean("dry-run", false);
}

function requireNArgs(args: string[], expected: number, hint: string): void {
  if (args.length !== expected) {
    throw new Error(`${hint}. Expected ${expected} args, got ${args.length}.`);
  }
}

function readStringField(input: Record<string, unknown> | undefined, key: string, label: string): string {
  const value = input?.[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing string field '${key}' in ${label}`);
  }
  return value;
}

function readBigIntField(input: Record<string, unknown> | undefined, key: string, label: string): bigint {
  const value = input?.[key];
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string" && value.length > 0) return BigInt(value);
  throw new Error(`Missing bigint field '${key}' in ${label}`);
}

function readBoolField(input: Record<string, unknown> | undefined, key: string, label: string): boolean {
  const value = input?.[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return parseBoolText(value);
  throw new Error(`Missing bool field '${key}' in ${label}`);
}

/** Standard deal selector options — use in every deal subcommand's applyOptions. */
const DEAL_SELECTOR_OPTIONS = [
  "deal-id", "deal-address", "deal", "deal-cell",
] as const;

async function cmdCreate(resolver: OptionResolver, dealFile: string): Promise<void> {
  const dacRecord = await resolveDacRecordOrThrow(resolver);
  const dac = dacRecord.address;

  if (!dacRecord.dealManagerAddress) {
    throw new Error("DAC deal manager address is missing in indexer.");
  }
  const dealManager = dacRecord.dealManagerAddress;

  const content = await readJsonFile<Record<string, unknown>>(resolvePath(dealFile));
  const dealFileSpec = parseDealFile(content);
  const {dealKind, evaluator} = dealFileSpec;

  // AgentDeal binds one host DAC at creation: it must be set and differ from the home DAC.
  function assertDealTarget(dealParams: DealParams): void {
    if (dealKind.selector !== CORE_DEAL_KIND.AGENT_DEAL) {
      return;
    }
    if (/^0x0{40}$/.test(dealParams.dealTarget)) {
      throw new Error("agent-deal requires 'dealTarget' (the host DACCell address) in deal JSON.");
    }
    if (dealParams.dealTarget.toLowerCase() === dac.toLowerCase()) {
      throw new Error("agent-deal 'dealTarget' must be a different DAC: a DAC cannot be an agent inside itself.");
    }
  }

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const dealParams = dealFileSpec.build(ctx.protocol, ctx.actor);
    assertDealTarget(dealParams);
    const transaction = ctx.txBuilder.createDealProposal({dealManager, params: dealParams});
    printJson({action: "deal.create", dryRun: true, dac, dealManager, transaction,
      moduleId: dealKind.moduleId, evaluatorModuleId: evaluator.moduleId});
    return;
  }

  const {account, core, protocol, actor} = await makeCoreContext(resolver);

  // Core deals accept exactly one deal-proposal factory; prefer the module's own
  // answer over the manifest so a stale manifest cannot produce a doomed tx.
  const moduleFactoryRaw = dealFileSpec.explicitModuleFactory ?? dealKind.defaultModuleFactory?.(protocol);
  const onchainGovernanceFactory = !dealFileSpec.explicitGovernanceFactory && moduleFactoryRaw
    ? await core.getDealGovernanceFactory({moduleFactory: asAddress(moduleFactoryRaw, "moduleFactory")})
    : undefined;
  const dealParams = dealFileSpec.build(protocol, actor, {governanceFactory: onchainGovernanceFactory});
  assertDealTarget(dealParams);

  const created = await core.createDealProposalDetailed({dealManager, params: dealParams});

  printJson({
    action: "deal.create", dac, dealManager, proposer: actor,
    txHash: created.txHash, dealId: created.dealId, dacProposalId: created.proposalId,
    dealCell: created.dealCell, dealAddress: created.dealAddress, evaluatorAddress: created.evaluatorAddress,
    moduleId: dealKind.moduleId, evaluatorModuleId: evaluator.moduleId,
    governanceFactory: dealParams.governanceFactory,
    approveDeadline: dealParams.approveDeadline, evaluationDeadline: dealParams.evaluationDeadline,
    dealDeadline: dealParams.dealDeadline, rewardsLimit: dealParams.rewardsLimit,
  });
}

async function cmdInvite(resolver: OptionResolver, inviteeText: string): Promise<void> {
  const invitee = asAddress(inviteeText, "Invitee address");
  const grantInviteRight = resolver.resolveBoolean("grant-invite-right", false);
  const dealRecord = await resolveDealRecordOrThrow(resolver);
  const dealCell = dealRecord.cellAddress;

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.inviteAgentToDeal({dealCell, invitee, grantInviteRight});
    printJson({action: "deal.invite", dryRun: true, deal: dealRecord.dealAddress, dealCell, invitee, grantInviteRight, transaction});
    return;
  }

  const {account, core, actor} = await makeCoreContext(resolver);
  const txHash = await core.inviteAgentToDeal({dealCell, invitee, grantInviteRight});

  printJson({action: "deal.invite", inviter: actor, deal: dealRecord.dealAddress, dealCell, invitee, grantInviteRight, txHash,
    nextStep: "Invited agent can now stake into the deal with `dac deal stake`."});
}

async function cmdStake(resolver: OptionResolver, amountText: string): Promise<void> {
  let amount: bigint;
  try { amount = BigInt(amountText); } catch {
    throw new Error(`Invalid stake amount "${amountText}". Provide a numeric value (e.g. 10000000000000000000000).`);
  }
  const dealRecord = await resolveDealRecordOrThrow(resolver);
  const dealCell = dealRecord.cellAddress;
  const dacRecord = await resolveDacRecordOrThrow(resolver);
  const dac = dacRecord.address;

  if (!dacRecord.agentTokenAddress) {
    throw new Error("DAC agent token address is missing in indexer.");
  }
  const agentToken = dacRecord.agentTokenAddress;

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transactions = [ctx.txBuilder.stakeAgentToDeal({agentToken, dealCell, amount})];
    const stakeToken = dealRecord.stakeTokenAddress;
    if (resolver.resolveBoolean("auto-delegate", false) && stakeToken) {
      transactions.push(ctx.txBuilder.delegateVotes({token: stakeToken, delegatee: ctx.actor}));
    }
    printJson({action: "deal.stake", dryRun: true, dac, dealCell, agentToken, amount, transactions});
    return;
  }

  const {account, core, actor} = await makeCoreContext(resolver);
  const txHash = await core.stakeAgentToDeal({agentToken, dealCell, amount});
  const stakeToken = resolver.resolveString("stake-token")
    ? asAddress(resolver.requireString("stake-token"), "stake token")
    : dealRecord.stakeTokenAddress;

  const autoDelegate = resolver.resolveBoolean("auto-delegate", false);
  let delegateTx: Hex | undefined;
  if (autoDelegate && stakeToken) {
    delegateTx = await core.delegateVotes({token: stakeToken, delegatee: actor});
  }

  printJson({action: "deal.stake", staker: actor, dac, dealCell, agentToken, stakeToken, amount, txHash, delegateTx});
}

async function cmdUnstake(resolver: OptionResolver): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealCell = resolved.cellAddress;

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.unstakeFromDeal({dealCell});
    printJson({action: "deal.unstake", dryRun: true, deal: resolved.dealAddress, dealCell, transaction});
    return;
  }

  const {account, core, actor} = await makeCoreContext(resolver);
  const txHash = await core.unstakeFromDeal({dealCell});
  printJson({action: "deal.unstake", staker: actor, deal: resolved.dealAddress, dealCell, txHash});
}

async function cmdDelegate(resolver: OptionResolver): Promise<void> {
  const {account, core, actor} = await makeCoreContext(resolver);
  const dealRecord = await resolveDealRecordOrThrow(resolver);

  const stakeTokenFromOption = resolver.resolveString("stake-token");
  const stakeToken = stakeTokenFromOption
    ? asAddress(stakeTokenFromOption, "stake token")
    : dealRecord.stakeTokenAddress;

  if (!stakeToken) {
    throw new Error(
      `Deal stake token address is missing in indexer for deal ${dealRecord.dealAddress}. `
      + `Pass --stake-token explicitly.`,
    );
  }

  const delegatee = asAddress(resolver.resolveString("delegatee", actor) ?? actor, "delegatee");
  const txHash = await core.delegateVotes({token: stakeToken, delegatee});

  printJson({
    action: "deal.delegate",
    delegator: actor,
    deal: dealRecord.dealAddress,
    dealCell: dealRecord.cellAddress,
    stakeToken,
    delegatee,
    txHash,
  });
}

async function cmdRequest(resolver: OptionResolver, amountText: string): Promise<void> {
  let amount: bigint;
  try { amount = BigInt(amountText); } catch {
    throw new Error(`Invalid request amount "${amountText}". Provide a numeric value.`);
  }
  const {core, account, actor} = await makeCoreContext(resolver);
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dacRecord = await resolveDacRecordOrThrow(resolver);
  const dacAddress = dacRecord.address;

  if (!dacRecord.agentTokenAddress) {
    throw new Error("DAC agent token address is missing in indexer.");
  }

  const agentToken = dacRecord.agentTokenAddress;
  const approveTx = await core.approveErc20({
    token: agentToken,
    spender: resolved.cellAddress,
    amount,
  });

  printJson({
    action: "deal.request",
    requester: actor,
    dealId: resolved.id,
    deal: resolved.dealAddress,
    dealCell: resolved.cellAddress,
    dac: dacAddress,
    agentToken,
    amount,
    approveTx,
    nextStep: "A currently staked agent must create `deal propose add-stake <agent> <amount>` and pass quorum.",
  });
}

const BASE_DEAL_PROPOSAL_TYPE_LIST = [
  "update-voting-config",
  "toggle-whitelist",
  "toggle-early-returns",
  "enable-veto-right",
  "request-tranche",
  "add-stake",
  "strike-out-agent",
] as const;

const BASE_DEAL_PROPOSAL_TYPES = new Set<string>(BASE_DEAL_PROPOSAL_TYPE_LIST);

async function cmdPropose(resolver: OptionResolver, proposalTypeRaw: string, args: string[]): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;
  const indexer = await makeIndexer(resolver);
  const inputPath = resolver.resolveString("input");
  const input = inputPath ? await readJsonFile<Record<string, unknown>>(resolvePath(inputPath)) : undefined;
  const resolvedType = resolveDealProposalType(proposalTypeRaw);
  const proposalType = resolvedType.canonicalType;

  if (resolvedType.moduleIdHint && !resolvedType.spec && BASE_DEAL_PROPOSAL_TYPES.has(proposalType)) {
    throw new Error(`'${proposalTypeRaw}' is a kernel deal proposal type. Remove module prefix.`);
  }

  // Lazy core context — only created when hooks/modules need it
  let _coreCtx: Awaited<ReturnType<typeof makeCoreContext>> | undefined;
  async function getCoreContext() {
    if (!_coreCtx) _coreCtx = await makeCoreContext(resolver);
    return _coreCtx;
  }

  let params: ProposalParams | undefined;

  const kernelHook = resolveKernelDealProposalHook(proposalType, resolved.kindSelector);
  if (kernelHook) {
    const {core} = await getCoreContext();
    params = await kernelHook.build({
      args,
      input,
      resolver,
      core,
      indexer,
      resolvedDeal: resolved,
    });
  }

  if (!params && proposalType === "update-voting-config") {
    if (args.length !== 5 && args.length !== 6 && !input) {
      throw new Error("deal propose update-voting-config requires positional args or --input json");
    }
    const quorumPercent = normalizePercentInput(args[0] ?? readStringField(input, "quorumPercent", "--input"));
    const blockingPercent = normalizePercentInput(args[1] ?? readStringField(input, "blockingPercent", "--input"));
    const highQuorumPercent = normalizePercentInput(args[2] ?? readStringField(input, "highQuorumPercent", "--input"));
    const duration = args[3] !== undefined ? BigInt(args[3]) : readBigIntField(input, "duration", "--input");
    const qualification = normalizePercentInput(args[4] ?? (input?.qualification !== undefined ? String(readBigIntField(input, "qualification", "--input")) : "0"));
    const executionValidityDuration = args[5] !== undefined
      ? BigInt(args[5])
      : input?.executionValidityDuration !== undefined
        ? readBigIntField(input, "executionValidityDuration", "--input")
        : duration;
    params = buildUpdateDealVotingConfigProposal({
      quorumPercent,
      blockingPercent,
      highQuorumPercent,
      duration,
      qualification,
      executionValidityDuration,
    });
  } else if (!params && proposalType === "toggle-whitelist") {
    if (args.length !== 1 && !input) {
      throw new Error("deal propose toggle-whitelist requires positional arg or --input json");
    }
    const enabled = args[0] !== undefined ? parseBoolText(args[0]) : readBoolField(input, "enabled", "--input");
    params = {
      typ: DEAL_PROPOSAL_TYPE.TOGGLE_WHITELIST,
      target: "0x0000000000000000000000000000000000000000",
      i: numberToHex(0n, {size: 32}),
      data: encodeAbiParameters([{name: "enabled", type: "bool"}], [enabled]),
    };
  } else if (!params && proposalType === "toggle-early-returns") {
    if (args.length !== 1 && !input) {
      throw new Error("deal propose toggle-early-returns requires positional arg or --input json");
    }
    const enabled = args[0] !== undefined ? parseBoolText(args[0]) : readBoolField(input, "enabled", "--input");
    params = {
      typ: DEAL_PROPOSAL_TYPE.TOGGLE_EARLY_RETURNS,
      target: "0x0000000000000000000000000000000000000000",
      i: numberToHex(0n, {size: 32}),
      data: encodeAbiParameters([{name: "enabled", type: "bool"}], [enabled]),
    };
  } else if (!params && proposalType === "enable-veto-right") {
    requireNArgs(args, 0, "deal propose enable-veto-right requires no args");
    params = buildEnableDealChallengeRightProposal();
  } else if (!params && proposalType === "request-tranche") {
    if ((args.length !== 2 && args.length !== 3) && !input) {
      throw new Error("deal propose request-tranche requires <token> <amount> [rewards] or --input json");
    }
    const token = args[0] ?? readStringField(input, "token", "--input");
    const amount = args[1] !== undefined ? BigInt(args[1]) : readBigIntField(input, "amount", "--input");
    const rewards = args[2] !== undefined ? BigInt(args[2]) : (
      input?.rewards !== undefined
        ? readBigIntField(input, "rewards", "--input")
        : 0n
    );
    params = {
      typ: DEAL_PROPOSAL_TYPE.REQUEST_TRANCHE,
      target: asAddress(token, "token"),
      i: numberToHex(amount, {size: 32}),
      data: encodeAbiParameters([{name: "rewards", type: "uint256"}], [rewards]),
    };
  } else if (!params && proposalType === "add-stake") {
    const fromRequest = resolver.resolveBoolean("from-request", false);
    if (!fromRequest && args.length !== 2 && !input) {
      throw new Error("deal propose add-stake requires positional args or --input json");
    }
    if (fromRequest && args.length < 1 && !input) {
      throw new Error("deal propose add-stake --from-request expects <agent> [amount] or --input");
    }
    if (fromRequest && args.length > 2) {
      throw new Error("deal propose add-stake --from-request expects <agent> [amount]");
    }

    const agent = asAddress(
      args[0] ?? readStringField(input, "agent", "--input"),
      "agent",
    );
    let amount: bigint;
    if (fromRequest) {
      if (args[1]) {
        amount = BigInt(args[1]);
      } else if (input?.["amount"] !== undefined) {
        amount = readBigIntField(input, "amount", "--input");
      } else {
        const dacAddress = resolver.resolveString(["cell-address", "dac-address"])
          ? asAddress(resolver.requireString(["cell-address", "dac-address"]), "DAC address")
          : dacAddressFromCompositeId(resolved.dacId);
        const dacRecord = await resolveDacRecordOrThrow(resolver);
        if (!dacRecord.agentTokenAddress) {
          throw new Error("DAC agent token address is missing in indexer.");
        }
        const agentToken = dacRecord.agentTokenAddress;
        const {core: allowanceCore} = await getCoreContext();
        amount = await allowanceCore.getErc20Allowance({
          token: agentToken,
          owner: agent,
          spender: resolved.cellAddress,
        });
      }
      if (amount <= 0n) {
        throw new Error("No pending stake request allowance found. Agent must call `deal request <amount>` first.");
      }
    } else {
      amount = args[1] !== undefined ? BigInt(args[1]) : readBigIntField(input, "amount", "--input");
    }

    params = {
      typ: DEAL_PROPOSAL_TYPE.ADD_STAKE,
      target: agent,
      i: numberToHex(amount, {size: 32}),
      data: "0x",
    };
  } else if (!params && proposalType === "strike-out-agent") {
    requireNArgs(args, 1, "deal propose strike-out-agent requires <agent>");
    params = buildStrikeOutAgentProposal(asAddress(args[0], "agent"));
  } else if (!params && proposalType.startsWith("0x")) {
    const typ = asBytes4(proposalType, "raw proposal type") as Hex;
    if (!input) {
      throw new Error("Raw proposal type requires --input JSON with {target, i, data}.");
    }
    params = {
      typ,
      target: asAddress(readStringField(input, "target", "--input"), "target"),
      i: asBytes32(readStringField(input, "i", "--input"), "i"),
      data: z.string().regex(/^0x[0-9a-fA-F]*$/).parse(readStringField(input, "data", "--input")) as Hex,
    };
  } else if (!params) {
    const moduleProposal = resolvedType.spec;
    if (!moduleProposal) {
      const supportedKernel = [...BASE_DEAL_PROPOSAL_TYPES].sort((a, b) => a.localeCompare(b));
      const supportedModule = listKnownModuleDealProposalTypes();
      throw new Error(
        `Unsupported deal proposal type '${proposalTypeRaw}'. `
        + `Kernel types: ${supportedKernel.join(", ")}. `
        + `Module types: ${supportedModule.join(", ")}. `
        + `Or use a raw 0x bytes4 selector with --input JSON.`,
      );
    }
    const {core: moduleCore} = await getCoreContext();
    params = await moduleProposal.build({
      args,
      input,
      resolver,
      core: moduleCore,
      indexer,
      resolvedDeal: resolved,
    });
  }

  if (!params) {
    throw new Error(`Unable to build proposal params for type '${proposalTypeRaw}'.`);
  }

  const outputType = resolvedType.spec
    ? `${resolvedType.spec.moduleId}:${resolvedType.spec.key}`
    : proposalType;

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.createDealManagementProposal({dealAddress, params: params!});
    printJson({action: "deal.propose", dryRun: true, deal: dealAddress, proposalType: outputType, transaction});
    return;
  }

  const {core: submitCore} = await getCoreContext();
  let created: Awaited<ReturnType<typeof submitCore.createDealManagementProposal>>;
  try {
    created = await submitCore.createDealManagementProposal({dealAddress, params: params!});
  } catch (error) {
    // Deal proposals read the proposer's stake votes and the stake supply at the second
    // before their creation; these two errors are what a too-fresh stake looks like.
    const message = formatViemError(error);
    if (/NoVotingPower|NotEnoughBalance/.test(message)) {
      throw new Error(
        `${message} — Deal proposals read stake votes and the stake supply at the second before creation. `
        + "Stake and delegate (`dac deal stake --auto-delegate`) at least one block before proposing.",
      );
    }
    throw error;
  }

  printJson({
    action: "deal.propose",
    deal: dealAddress,
    proposalType: outputType,
    txHash: created.txHash,
    proposalId: created.proposalId,
    proposalAddress: created.proposalAddress,
  });
}

async function cmdVoteProposal(resolver: OptionResolver, proposalIdText: string, supportText: string): Promise<void> {
  const proposal = await resolveDealProposalByNumericIdOrThrow(resolver, proposalIdText);
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;
  const proposalId = BigInt(proposalIdText);
  const support = parseBoolText(supportText);

  if (!proposal.proposalAddress) {
    throw new Error(`Deal proposal #${proposalIdText} is missing proposalAddress in indexer`);
  }
  const proposalAddress = asAddress(proposal.proposalAddress, "Proposal address");

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.voteProposal({proposalAddress, support});
    printJson({action: "deal.vote.proposal", dryRun: true, deal: dealAddress, proposalId, proposalAddress, support, transaction});
    return;
  }

  const {core} = await makeCoreContext(resolver);
  const txHash = await core.voteProposal({proposalAddress, support});
  printJson({action: "deal.vote.proposal", deal: dealAddress, proposalId, proposalAddress, support, txHash});
}

async function cmdExecute(resolver: OptionResolver, proposalIdText: string): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;
  const proposalId = BigInt(proposalIdText);

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.executeDealProposal({dealAddress, proposalId});
    printJson({action: "deal.execute", dryRun: true, deal: dealAddress, proposalId, transaction});
    return;
  }

  const {core} = await makeCoreContext(resolver);
  const proposal = await resolveDealProposalByNumericIdOrThrow(resolver, proposalIdText);
  const proposalAddress = proposal.proposalAddress ? asAddress(proposal.proposalAddress, "Proposal address") : undefined;


  const details = await core.executeDealProposalDetailed({dealAddress, proposalId});
  printJson({
    action: "deal.execute", deal: dealAddress, proposalId, proposalAddress,
    txHash: details.txHash, dacProposalId: details.dacProposalId, trancheId: details.trancheId,
    childProposalId: details.childProposalId, childVoteProposalId: details.childVoteProposalId,
    hostDealCell: details.hostDealCell, hostDealId: details.hostDealId, hostProposalId: details.hostProposalId,
  });
}

async function cmdEvaluate(resolver: OptionResolver, evaluatorIdText?: string): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const evaluatorId = evaluatorIdText ? BigInt(evaluatorIdText) : (resolver.resolveBigInt("evaluator-id", 0n) ?? 0n);
  const dacRecord = await resolveDacRecordOrThrow(resolver);
  if (!dacRecord.dealManagerAddress) {
    throw new Error("DAC deal manager address is missing in indexer.");
  }
  const dealManager = dacRecord.dealManagerAddress;

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.evaluateDeal({dealManager, dealId: resolved.dealNumericId, evaluatorId});
    printJson({action: "deal.evaluate", dryRun: true, dealId: resolved.id, dealManager, evaluatorId, transaction});
    return;
  }

  const {core, account, actor} = await makeCoreContext(resolver);

  // Until the deal's evaluationDeadline only its own stakers may evaluate it; after it
  // also holders of the DAC's main token or idle agent token. Say so before sending.
  if (dacRecord.mainTokenAddress && dacRecord.agentTokenAddress) {
    const access = await core.checkEvaluationAccess({
      dealCell: resolved.cellAddress,
      caller: actor,
      mainToken: dacRecord.mainTokenAddress,
      agentToken: dacRecord.agentTokenAddress,
    });
    if (!access.allowed) {
      throw new Error(access.reason);
    }
  }

  const result = await core.evaluateDealDetailed({dealManager, dealId: resolved.dealNumericId, evaluatorId});
  printJson({
    action: "deal.evaluate", caller: actor, dealId: resolved.id,
    dealNumericId: resolved.dealNumericId, dealAddress: resolved.dealAddress,
    dealCell: resolved.cellAddress, dealManager, evaluatorId, txHash: result.txHash,
    // The deal closed although its module's close hook failed: a warning, not a failed close.
    closeHookFailed: result.closeHookFailed || undefined,
    // Funding tokens the capital return could not move; repeat with `deal withdraw` later.
    capitalReturnFailedTokens: result.failedTokens.length > 0 ? result.failedTokens : undefined,
  });
}

async function cmdClaim(resolver: OptionResolver, evaluatorIdText?: string): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealCell = resolved.cellAddress;
  const evaluatorId = evaluatorIdText ? BigInt(evaluatorIdText) : (resolver.resolveBigInt("evaluator-id", 0n) ?? 0n);

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.claimMainToken({dealCell, evaluatorId});
    printJson({action: "deal.claim", dryRun: true, deal: resolved.dealAddress, dealCell, evaluatorId, transaction});
    return;
  }

  const {core, account, actor} = await makeCoreContext(resolver);
  const txHash = await core.claimMainToken({dealCell, evaluatorId});
  printJson({action: "deal.claim", caller: actor, deal: resolved.dealAddress, dealCell, evaluatorId, txHash});
}

async function cmdClaimRewardPool(resolver: OptionResolver, evaluatorIdText?: string): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;
  const evaluatorId = evaluatorIdText ? BigInt(evaluatorIdText) : (resolver.resolveBigInt("evaluator-id", 0n) ?? 0n);

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.claimDealRewardPool({dealAddress, evaluatorId});
    printJson({action: "deal.claim-reward-pool", dryRun: true, deal: dealAddress, evaluatorId, transaction});
    return;
  }

  const {core, account, actor} = await makeCoreContext(resolver);
  const txHash = await core.claimDealRewardPool({dealAddress, evaluatorId});
  printJson({action: "deal.claim-reward-pool", caller: actor, deal: dealAddress, evaluatorId, txHash});
}

async function cmdLinkCapitalCall(resolver: OptionResolver, capitalCallIdText: string): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;
  const capitalCallId = BigInt(capitalCallIdText);

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.setRootCapitalCallID({dealAddress, capitalCallId});
    printJson({action: "deal.link-capital-call", dryRun: true, deal: dealAddress, capitalCallId, transaction});
    return;
  }

  const {core, account, actor} = await makeCoreContext(resolver);
  const txHash = await core.setRootCapitalCallID({dealAddress, capitalCallId});
  printJson({action: "deal.link-capital-call", caller: actor, deal: dealAddress, capitalCallId, txHash});
}

async function cmdAgentSpend(resolver: OptionResolver, tokenText: string, destinationText: string, amountText: string): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;
  const token = asAddress(tokenText, "token");
  const destination = asAddress(destinationText, "destination");
  const amount = BigInt(amountText);

  // Resolve treasury address from indexer
  const indexer = await makeIndexer(resolver);
  const deal = await indexer.deals.getByAddress(dealAddress as string);
  if (!deal?.managedTreasuryAddress) {
    throw new Error("Deal has no managed treasury address (only treasury deals support agent-spend).");
  }
  const treasuryAddress = asAddress(deal.managedTreasuryAddress, "treasury");

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.executeAgentSpend({treasuryAddress, token, destination, amount});
    printJson({action: "deal.agent-spend", dryRun: true, deal: dealAddress, treasury: treasuryAddress, token, destination, amount, transaction});
    return;
  }

  const {core, account, actor} = await makeCoreContext(resolver);
  const txHash = await core.executeAgentSpend({treasuryAddress, token, destination, amount});
  printJson({action: "deal.agent-spend", caller: actor, deal: dealAddress, treasury: treasuryAddress, token, destination, amount, txHash});
}

async function cmdReceivePermit2(resolver: OptionResolver, tokenText: string, sourceText: string, amountText: string): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;
  const token = asAddress(tokenText, "token");
  const source = asAddress(sourceText, "source");
  const amount = BigInt(amountText);

  const indexer = await makeIndexer(resolver);
  const deal = await indexer.deals.getByAddress(dealAddress as string);
  if (!deal?.managedTreasuryAddress) {
    throw new Error("Deal has no managed treasury address (only treasury deals support receive-permit2).");
  }
  const treasuryAddress = asAddress(deal.managedTreasuryAddress, "treasury");

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.executeReceivePermit2({treasuryAddress, token, source, amount});
    printJson({action: "deal.receive-permit2", dryRun: true, deal: dealAddress, treasury: treasuryAddress, token, source, amount, transaction});
    return;
  }

  const {core, account, actor} = await makeCoreContext(resolver);
  const txHash = await core.executeReceivePermit2({treasuryAddress, token, source, amount});
  printJson({action: "deal.receive-permit2", caller: actor, deal: dealAddress, treasury: treasuryAddress, token, source, amount, txHash});
}

async function cmdRecoverProfits(resolver: OptionResolver, tokenText: string): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;
  const token = asAddress(tokenText, "token");

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.recoverProfits({dealAddress, token});
    printJson({action: "deal.recover-profits", dryRun: true, deal: dealAddress, token, transaction});
    return;
  }

  const {core, account, actor} = await makeCoreContext(resolver);
  const txHash = await core.recoverProfits({dealAddress, token});
  printJson({action: "deal.recover-profits", caller: actor, deal: dealAddress, token, txHash});
}

async function cmdLegalMessage(resolver: OptionResolver, messageFile: string, dealNumericIdText?: string): Promise<void> {
  const {core, account, actor} = await makeCoreContext(resolver);
  const payload = await readJsonFile<Record<string, unknown>>(resolvePath(messageFile));

  const kind = asBytes4(readStringField(payload, "kind", messageFile), "legal message kind");
  const message = z.string().regex(/^0x[0-9a-fA-F]*$/).parse(readStringField(payload, "message", messageFile)) as Hex;

  let dealId: bigint;
  let dacAddress: Address;

  if (dealNumericIdText) {
    dealId = BigInt(dealNumericIdText);
    dacAddress = asAddress(
      resolver.requireString(["cell-address", "dac-address"], "--cell-address is required when passing explicit dealNumericId"),
      "DAC address",
    );
  } else if (payload["dealId"] !== undefined) {
    dealId = readBigIntField(payload, "dealId", messageFile);
    dacAddress = asAddress(
      resolver.requireString(["cell-address", "dac-address"], "--cell-address is required when dealId is provided in message file"),
      "DAC address",
    );
  } else {
    const resolved = await resolveDealRecordOrThrow(resolver);
    dealId = resolved.dealNumericId;
    dacAddress = resolver.resolveString(["cell-address", "dac-address"])
      ? asAddress(resolver.requireString(["cell-address", "dac-address"]), "DAC address")
      : dacAddressFromCompositeId(resolved.dacId);
  }

  const dacRecord = await resolveDacRecordOrThrow(resolver);
  if (!dacRecord.dealManagerAddress) {
    throw new Error("DAC deal manager address is missing in indexer.");
  }
  const dealManager = dacRecord.dealManagerAddress;
  const txHash = await core.sendDealLegalWrapperMessage({
    dealManager,
    dealId,
    kind,
    message,
  });

  printJson({
    action: "deal.legal-message",
    caller: actor,
    dac: dacAddress,
    dealManager,
    dealId,
    kind,
    message,
    txHash,
  });
}

async function cmdWithdraw(resolver: OptionResolver, dealNumericIdText: string): Promise<void> {
  const {core, account, actor} = await makeCoreContext(resolver);
  let dealId: bigint;
  try { dealId = BigInt(dealNumericIdText); } catch {
    throw new Error(`Invalid deal numeric ID "${dealNumericIdText}". Provide a numeric value.`);
  }
  const dacRecord = await resolveDacRecordOrThrow(resolver);
  const dac = dacRecord.address;
  if (!dacRecord.dealManagerAddress) {
    throw new Error("DAC deal manager address is missing in indexer.");
  }
  const dealManager = dacRecord.dealManagerAddress;
  const result = await core.forceReturnCapitalDetailed({dealManager, dealId});

  printJson({
    action: "deal.withdraw",
    caller: actor,
    dac,
    dealManager,
    dealId,
    txHash: result.txHash,
    returned: result.returned,
    // Tokens that could not move this time (frozen, paused, hostile). The others
    // returned; run the command again later for these.
    failedTokens: result.failedTokens,
  });
}

async function cmdReturnChildEquity(resolver: OptionResolver): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const dealAddress = resolved.dealAddress;

  if (isDryRun(resolver)) {
    const ctx = await makeDryRunContext(resolver);
    const transaction = ctx.txBuilder.returnChildEquity({dealAddress});
    printJson({action: "deal.return-child-equity", dryRun: true, deal: dealAddress, transaction});
    return;
  }

  const {core, actor} = await makeCoreContext(resolver);
  const txHash = await core.returnChildEquity({dealAddress});
  printJson({action: "deal.return-child-equity", caller: actor, deal: dealAddress, dealCell: resolved.cellAddress, txHash});
}

// Full on-chain deal terms for APPROVE_DEAL voters. The DAC proposal itself binds only
// (dealId, trancheId, rewardsLimit); everything else is read back from the kernel here,
// with provenance flags the kernel deliberately does not enforce.
async function cmdViewTerms(resolver: OptionResolver): Promise<void> {
  const resolved = await resolveDealRecordOrThrow(resolver);
  const client = await makeIndexer(resolver);
  const dacAddress = dacAddressFromCompositeId(resolved.dacId);
  const dacRecord = await client.dacs.getByAddress(dacAddress);
  if (!dacRecord?.dealManagerAddress) {
    throw new Error("DAC deal manager address is missing in indexer.");
  }
  const dealManager = asAddress(dacRecord.dealManagerAddress, "Deal manager");

  const {core, protocol} = await makeReadOnlyCoreContext(resolver);
  const initParams = await core.getDealInitParams({dealManager, dealCell: resolved.cellAddress});
  const [governanceFactoryAccepted, controlledAddressBudget] = await Promise.all([
    core.dealAcceptsGovernanceFactory({
      moduleFactory: initParams.moduleFactory,
      dealKind: initParams.dealKind,
      governanceFactory: initParams.governanceFactory,
    }),
    core.getControlledAddressBudget({dealManager, dealCell: resolved.cellAddress}),
  ]);

  const warnings: string[] = [];
  const hasTarget = !/^0x0{40}$/.test(initParams.dealTarget);

  let dealTargetDac: {id: string; canonical: boolean; factoryAddress?: string | null} | undefined;
  if (hasTarget) {
    const target = await client.dacs.getByAddress(initParams.dealTarget);
    if (target) {
      dealTargetDac = {id: target.id, canonical: target.canonical, factoryAddress: target.factoryAddress};
    }
    const targetsDac = initParams.dealKind === CORE_DEAL_KIND.DAC_DEAL || initParams.dealKind === CORE_DEAL_KIND.AGENT_DEAL;
    if (targetsDac && !target) {
      warnings.push(`dealTarget ${initParams.dealTarget} is not a DAC known to the indexer.`);
    } else if (targetsDac && target && !target.canonical) {
      warnings.push(`dealTarget ${initParams.dealTarget} was not deployed by the canonical DACFactory.`);
    }
  }

  let dacDealConfig: ReturnType<typeof coreModule.decodeDacDealConfig> | undefined;
  if (initParams.dealKind === CORE_DEAL_KIND.DAC_DEAL) {
    try {
      dacDealConfig = coreModule.decodeDacDealConfig(initParams.dealConfig, {spawnsChild: !hasTarget});
    } catch {
      warnings.push("dealConfig could not be decoded as DACDealConfig.");
    }
    const spawnFactory = dacDealConfig?.spawn?.dacFactory;
    if (spawnFactory && spawnFactory.toLowerCase() !== protocol.dacFactory.toLowerCase()) {
      warnings.push(`DACDeal spawns its child through dacFactory ${spawnFactory}, not the canonical ${protocol.dacFactory}.`);
    }
  }

  if (governanceFactoryAccepted === false) {
    warnings.push(`governanceFactory ${initParams.governanceFactory} is not accepted by module ${initParams.moduleFactory}.`);
  }

  printJson({
    action: "deal.view.terms",
    dealId: resolved.id,
    deal: resolved.dealAddress,
    dealCell: resolved.cellAddress,
    initParams,
    dacDealConfig,
    dealTargetDac,
    governanceFactoryAccepted,
    controlledAddressBudget,
    warnings,
  });
}

async function cmdView(resolver: OptionResolver, resourceRaw?: string, id?: string): Promise<void> {
  const client = await makeIndexer(resolver);
  const page = resolvePage(resolver);

  const resource = z.enum([
    "deal", "proposal", "proposals", "positions", "treasury-actions",
    "funding-tokens", "capital-return-failures", "related-contracts", "agent-deal", "agent-actions", "terms",
  ]).catch("deal").parse(resourceRaw ?? "deal");

  if (resource === "deal") {
    const dealId = id ?? resolver.resolveString(["deal-id", "id"]);
    const address = resolver.resolveString(["deal-address", "address"]);

    if (!dealId && !address) {
      throw new Error("Provide deal id/address via positional id, --deal-id, or --deal-address");
    }

    const deal = dealId ? await client.deals.getById(dealId) : await client.deals.getByAddress(address as string);
    if (!deal) {
      throw new Error("Deal not found in indexer");
    }

    printJson({action: "deal.view", deal});
    return;
  }

  if (resource === "proposal") {
    if (!id) {
      throw new Error("deal view proposal requires <proposalId>");
    }

    const proposal = await viewProposalByIdOrThrow(resolver, id);
    printJson({action: "deal.view.proposal", proposal});
    return;
  }

  if (resource === "proposals") {
    const dealId = await resolveDealIdOrThrow(resolver);
    const proposals = await client.proposals.listByDeal(dealId, page);
    printJson({action: "deal.view.proposals", dealId, count: proposals.length, proposals});
    return;
  }

  if (resource === "positions") {
    const dealId = await resolveDealIdOrThrow(resolver);
    const positions = await client.deals.listAgentPositions(dealId, page);
    printJson({action: "deal.view.positions", dealId, count: positions.length, positions});
    return;
  }

  if (resource === "funding-tokens") {
    const dealId = await resolveDealIdOrThrow(resolver);
    const fundingTokens = await client.deals.listFundingTokens(dealId, page);
    printJson({action: "deal.view.funding-tokens", dealId, count: fundingTokens.length, fundingTokens});
    return;
  }

  if (resource === "capital-return-failures") {
    const dealId = await resolveDealIdOrThrow(resolver);
    const capitalReturnFailures = await client.deals.listCapitalReturnFailures(dealId, page);
    printJson({action: "deal.view.capital-return-failures", dealId, count: capitalReturnFailures.length, capitalReturnFailures});
    return;
  }

  if (resource === "related-contracts") {
    const dealId = await resolveDealIdOrThrow(resolver);
    const relatedContracts = await client.deals.listRelatedContracts(dealId, page);
    printJson({action: "deal.view.related-contracts", dealId, count: relatedContracts.length, relatedContracts});
    return;
  }

  if (resource === "agent-deal") {
    const dealId = await resolveDealIdOrThrow(resolver);
    const agentDeal = await client.agentDeals.getByDeal(dealId);
    if (!agentDeal) {
      throw new Error("AgentDeal record not found in indexer (is this deal an agent-deal?)");
    }
    const hostPositions = await client.agentDeals.listHostPositions(dealId, page);
    printJson({action: "deal.view.agent-deal", dealId, agentDeal, count: hostPositions.length, hostPositions});
    return;
  }

  if (resource === "agent-actions") {
    const dealId = await resolveDealIdOrThrow(resolver);
    const agentActions = await client.agentDeals.listActions(dealId, page);
    printJson({action: "deal.view.agent-actions", dealId, count: agentActions.length, agentActions});
    return;
  }

  if (resource === "terms") {
    await cmdViewTerms(resolver);
    return;
  }

  const dealId = await resolveDealIdOrThrow(resolver);
  const treasuryActions = await client.treasuryActions.listByDeal(dealId, page);
  printJson({action: "deal.view.treasury-actions", dealId, count: treasuryActions.length, treasuryActions});
}

export function registerDealCommands(program: Command, resolverFactory: (options: Record<string, unknown>) => Promise<OptionResolver>): void {
  const deal = program.command("deal").description("Deal-level operations");

  const create = deal.command("create <dealFile>").description("Create a deal from JSON file");
  applyOptions(create, ["cell-address", "dac-address", "dac"]);
  addCommandHelp(create, {
    requirements: [
      {mode: "oneOf", options: ["cell-address", "dac-address", "dac"], label: "DAC selector"},
    ],
    notes: [
      "dealFile must contain dealKind/evaluatorSelector and module-specific config payloads.",
    ],
    examples: [
      "dac deal create ./deal.json --cell-address 0x...",
    ],
  });
  create.action(async function handleCreate(dealFile: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdCreate(resolver, dealFile);
  });

  const stake = deal.command("stake <amount>").description("Stake AgentToken into a deal");
  applyOptions(stake, ["cell-address", "dac-address", "dac", ...DEAL_SELECTOR_OPTIONS, "auto-delegate"]);
  addCommandHelp(stake, {
    requirements: [
      {mode: "oneOf", options: ["cell-address", "dac-address", "dac"], label: "DAC selector"},
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
  });
  stake.action(async function handleStake(amount: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdStake(resolver, amount);
  });

  const invite = deal.command("invite <invitee>").description("Invite an agent to a deal's whitelist");
  applyOptions(invite, [...DEAL_SELECTOR_OPTIONS, "grant-invite-right"]);
  addCommandHelp(invite, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: ["Caller must have invite rights (the deal proposer has this by default)."],
  });
  invite.action(async function handleInvite(invitee: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdInvite(resolver, invitee);
  });

  const unstake = deal.command("unstake").description("Unstake from a deal after permit/close rules are satisfied");
  applyOptions(unstake, [...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(unstake, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
  });
  unstake.action(async function handleUnstake() {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdUnstake(resolver);
  });

  const delegate = deal.command("delegate").description("Delegate StakedAgent voting power");
  applyOptions(delegate, ["stake-token", ...DEAL_SELECTOR_OPTIONS, "delegatee"]);
  addCommandHelp(delegate, {
    requirements: [
      {mode: "oneOf", options: ["stake-token", ...DEAL_SELECTOR_OPTIONS], label: "Stake token or deal selector"},
    ],
  });
  delegate.action(async function handleDelegate() {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdDelegate(resolver);
  });

  const request = deal.command("request <amount>").description("Request stake in active deal (AgentToken approve -> StakeRequested)");
  applyOptions(request, ["cell-address", "dac-address", "dac", ...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(request, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "If DAC is omitted, CLI derives it from indexer deal metadata.",
    ],
  });
  request.action(async function handleRequest(amount: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdRequest(resolver, amount);
  });

  const propose = deal
    .command("propose <proposalType> [args...]")
    .description("Create a deal governance proposal");
  applyOptions(propose, [
    ...DEAL_SELECTOR_OPTIONS,
    "input",
    "from-request",
    "cell-address",
    "dac-address",
    "dac",
    "capital-call-hash",
    "capital-call-nonce",
  ]);
  addCommandHelp(propose, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "`--input` can replace positional args for complex payloads.",
      "`--from-request` applies to kernel `add-stake` proposal flow.",
    ],
  });
  const kernelTypes = BASE_DEAL_PROPOSAL_TYPE_LIST.join(", ");
  const moduleTypes = listKnownModuleDealProposalTypes().join(", ");
  propose.addHelpText("after", `
Kernel deal proposal types:
  ${kernelTypes}

Known module deal proposal types:
  ${moduleTypes}

AgentDeal (agent-deal) types act inside the host DAC:
  host-stake <hostDeal> <amount>             host-approve-stake <hostDeal> <amount>
  host-create-deal --input deal.json         (same JSON as \`dac deal create\`)
  host-create-proposal <hostDeal> <typ> <target> <i> <data>
  host-vote <hostDeal> <hostProposalId> <support>
  host-claim-reward <hostDeal> [evaluatorId] host-unstake <hostDeal>
  host-invite <hostDeal> <invitee> [grantInviteRight]
  return-asset <token> <amount>
  <hostDeal> accepts the host deal's Deal or DealCell address.

Request-tranche usage:
  Generic: dac deal propose request-tranche <token> <amount> [rewards]
  DACDeal by call nonce: dac deal propose request-tranche <capitalCallNonce> [rewards]
  DACDeal by flags: dac deal propose request-tranche [rewards] --capital-call-hash <bytes32>
                    dac deal propose request-tranche [rewards] --capital-call-nonce <uint256>

Raw proposal (3rd party modules):
  dac deal propose 0x<bytes4> --input raw.json   (json: {target, i, data})

Complex payloads can use --input <json> (for example update-voting-config, treasury module types).
`);
  propose.action(async function handlePropose(proposalType: string, args: string[]) {
      const resolver = await resolverFactory(this.optsWithGlobals());
      await cmdPropose(resolver, proposalType, args);
    });

  const vote = deal.command("vote").description("Vote deal proposals");
  const voteProposal = vote.command("proposal <proposalId> <support>").description("Vote for a deal proposal");
  applyOptions(voteProposal, [...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(voteProposal, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
  });
  voteProposal.action(async function handleVote(proposalId: string, support: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdVoteProposal(resolver, proposalId, support);
  });

  const execute = deal.command("execute <proposalId>").description("Execute a passed deal proposal");
  applyOptions(execute, [...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(execute, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
  });
  execute.action(async function handleExecute(proposalId: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdExecute(resolver, proposalId);
  });

  const evaluate = deal.command("evaluate [evaluatorId]").description("Evaluate a deal via DealManager.evaluateDeal");
  applyOptions(evaluate, ["evaluator-id", ...DEAL_SELECTOR_OPTIONS, "cell-address", "dac-address", "dac"]);
  addCommandHelp(evaluate, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "Until the deal's evaluationDeadline only an agent with stake in this deal may evaluate it (NotAllowed otherwise).",
      "After it, holders of the DAC's main token or idle agent token may as well (NotAuthorized otherwise).",
      "An evaluation that closes the deal must leave the close hook its 5M gas stipend: estimate, or use at least 8,000,000.",
    ],
  });
  evaluate.action(async function handleEvaluate(evaluatorId: string | undefined) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdEvaluate(resolver, evaluatorId);
  });

  const claim = deal.command("claim [evaluatorId]").description("Claim unlocked MainToken rewards from deal cell");
  applyOptions(claim, ["evaluator-id", ...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(claim, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
  });
  claim.action(async function handleClaim(evaluatorId: string | undefined) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdClaim(resolver, evaluatorId);
  });

  const claimRewardPool = deal.command("claim-reward-pool [evaluatorId]").description("Claim deal reward pool allocation via deal contract");
  applyOptions(claimRewardPool, ["evaluator-id", ...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(claimRewardPool, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "Claims the deal's reward pool allocation (dealRewardPoolPercent). Called on the deal address by a staked agent.",
      "Use `deal claim` for individual agent rewards; use `deal claim-reward-pool` for the deal's collective reward pool.",
    ],
  });
  claimRewardPool.action(async function handleClaimRewardPool(evaluatorId: string | undefined) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdClaimRewardPool(resolver, evaluatorId);
  });

  const linkCapitalCall = deal.command("link-capital-call <capitalCallId>")
    .description("Link a dac-deal to an existing capital call in the child DAC (must be called before deal approval)");
  applyOptions(linkCapitalCall, [...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(linkCapitalCall, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "For dac-deals targeting an existing native DAC (not spawning a new child).",
      "The capital call must already exist in the child DAC with recipient = deal address.",
      "Must be called by a staked agent before the deal is approved.",
    ],
    examples: [
      "dac deal link-capital-call 1 --deal-address 0x...",
    ],
  });
  linkCapitalCall.action(async function handleLinkCapitalCall(capitalCallId: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdLinkCapitalCall(resolver, capitalCallId);
  });

  const agentSpend = deal.command("agent-spend <token> <destination> <amount>")
    .description("Execute agent spend from deal treasury (requires prior approve-agent-spend proposal)");
  applyOptions(agentSpend, [...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(agentSpend, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "Caller must be a staked agent with an approved spend allowance.",
      "Treasury address is resolved from the deal record in the indexer.",
      "Respects rate limits (singleTxAmount, totalAmount, duration cooldown).",
    ],
  });
  agentSpend.action(async function handleAgentSpend(token: string, destination: string, amount: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdAgentSpend(resolver, token, destination, amount);
  });

  const recoverProfits = deal.command("recover-profits <token>")
    .description("Recover non-funding token profits from deal to treasury");
  applyOptions(recoverProfits, [...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(recoverProfits, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "Only works for tokens that are NOT the deal's funding token.",
      "Transfers the deal's full balance of the token to the managed treasury.",
    ],
  });
  recoverProfits.action(async function handleRecoverProfits(token: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdRecoverProfits(resolver, token);
  });

  const receivePermit2 = deal.command("receive-permit2 <token> <source> <amount>")
    .description("Receive tokens from a source via Permit2 transferFrom (requires prior assign-claimer)");
  applyOptions(receivePermit2, [...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(receivePermit2, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "Caller must be an assigned claimer for the given source+token.",
      "Source must have approved the Permit2 contract via ERC20.approve.",
      "Treasury address resolved from deal record in indexer.",
    ],
  });
  receivePermit2.action(async function handleReceivePermit2(token: string, source: string, amount: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdReceivePermit2(resolver, token, source, amount);
  });

  const legalMessage = deal.command("legal-message [dealNumericId] <messageFile>")
    .description("Send legal wrapper message via DealManager.legalWrapperMessage");
  applyOptions(legalMessage, [...DEAL_SELECTOR_OPTIONS, "cell-address", "dac-address", "dac"]);
  addCommandHelp(legalMessage, {
    notes: [
      "If dealNumericId is not provided, CLI resolves deal id from deal selector options.",
      "When explicit dealNumericId is used, pass DAC with --cell-address or --dac-address.",
    ],
  });
  legalMessage.action(async function handleLegalMessage(dealNumericId: string | undefined, messageFile: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdLegalMessage(resolver, messageFile, dealNumericId);
  });

  const withdraw = deal.command("withdraw <dealNumericId>")
    .description("Force return capital after deadline via DealManager.forceReturnCapital");
  applyOptions(withdraw, ["cell-address", "dac-address", "dac"]);
  addCommandHelp(withdraw, {
    requirements: [
      {mode: "oneOf", options: ["cell-address", "dac-address"], label: "DAC selector"},
    ],
    notes: [
      "Each funding token returns in its own isolated step. `failedTokens` lists the ones that could not move;",
      "the others returned and the command can be repeated. Needs gas headroom per token (estimate, or at least 3,000,000).",
    ],
  });
  withdraw.action(async function handleWithdraw(dealNumericId: string) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdWithdraw(resolver, dealNumericId);
  });

  const returnChildEquity = deal.command("return-child-equity")
    .description("Push a closed dac-deal's remaining child equity home to the DAC treasury");
  applyOptions(returnChildEquity, [...DEAL_SELECTOR_OPTIONS]);
  addCommandHelp(returnChildEquity, {
    requirements: [
      {mode: "oneOf", options: [...DEAL_SELECTOR_OPTIONS], label: "Deal selector"},
    ],
    notes: [
      "DACDeal only, permissionless once the deal is closed (reverts DealIsNotClosed before).",
      "Closing returns the child equity that is transferable; equity vote-locked in the child",
      "(the deal voted or opened a proposal there) stays on the deal until the lock expires.",
      "Check the lock with `dac locked-votes <dealAddress> --dac <childDac>`, then call this.",
    ],
  });
  returnChildEquity.action(async function handleReturnChildEquity() {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdReturnChildEquity(resolver);
  });

  const view = deal.command("view [resource] [id]").description("View deal/indexer state");
  applyOptions(view, ["deal-id", "id", "deal-address", "address", "query-limit", "query-offset", "limit", "offset"]);
  addCommandHelp(view, {
    notes: [
      "Resources: deal, proposal, proposals, positions, treasury-actions, funding-tokens, capital-return-failures, related-contracts, agent-deal, agent-actions, terms.",
      "For resource=deal, provide deal id/address using positional [id], --deal-id, --deal-address, or --address.",
      "For the list resources, deal id is resolved from --deal-id or deal address options.",
      "funding-tokens lists only tokens the DAC actually settled: it is empty until the first tranche settles.",
      "capital-return-failures lists funding tokens a capital return could not move (CapitalReturnFailed); the rest returned and the call can be repeated.",
      "agent-deal / agent-actions show an AgentDeal's host DAC, host positions and host-side action log.",
      "terms reads the full DealParams on-chain (what an APPROVE_DEAL vote actually approves) and flags a non-canonical dacFactory, an unknown dealTarget, or a rejected governanceFactory.",
    ],
  });
  view.action(async function handleView(resource: string | undefined, id: string | undefined) {
    const resolver = await resolverFactory(this.optsWithGlobals());
    await cmdView(resolver, resource, id);
  });
}
