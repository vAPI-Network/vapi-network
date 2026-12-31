import { tasksErrorResult } from "../../tool-result.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  getVapiPaths,
  loadConfig,
  spendCapsForWallet,
  type SecretStore,
  type WalletStore,
} from "@vapi-network/core";
import {
  checkSubmitInput,
  taskV2PreparedSchema,
  executeTaskV2,
  commitBountyEntryTask,
  withdrawBountyCommitmentTask,
  taskUsesV2,
  POOL_HUMAN_CHECK,
  recoverTaskV2,
  readTaskV2ReviewerStatus,
  runTaskV2Jury,
  runTaskV2Vote,
  TASK_V2_VOTE_OUTCOMES,
  taskV2ActionSchema,
  taskV2ConsentSchema,
  taskV2IndexSchema,
  taskV2ProofSchema,
  taskV2StepSchema,
  type TaskV2Action,
  type TaskV2Consent,
  proposalDurationSeconds,
  TASK_LIMITS,
  TASK_WATCH_STATES,
  TaskInputError,
  TaskOperationError,
  TasksScopeCreationError,
  awardTask,
  requestAwardConsentTask,
  createPendingTransactions,
  createTasksChain,
  createScopeBindings,
  createTasksRpcFor,
  readTaskV2Limits,
  type TaskV2LimitsReader,
  deliverTaskOperation,
  disputeTaskOperation,
  counterEvidenceTaskOperation,
  resolveUnmatchedTaskOperation,
  fundTaskOperation,
  fundTaskWithX402,
  requireTaskMethod,
  taskMoneySnapshot,
  messageTask,
  questionsTask,
  askTask,
  answerTask,
  replyTask,
  taskQuestionBodySchema,
  taskQuestionAnswerBodySchema,
  newTaskQuestionIdSchema,
  lazyTasksChain,
  missingTasksChain,
  nextTaskEvents,
  parseTaskDuration,
  parseUsdToBaseUnits,
  postTask,
  hireTask,
  hireInputSchema,
  poolClaimsTask,
  poolClaimMediaTask,
  poolAllowlistTask,
  replacePoolAllowlistTask,
  poolInviteCountSchema,
  poolInvitesTask,
  createPoolInvitesTask,
  prepareTaskPost,
  taskDeliverableSchema,
  taskPostCategoryFields,
  taskPostCategorySchema,
  taskTermsFields,
  poolTermsSchema,
  checkinInputSchema,
  claimPoolTask,
  proposeTask,
  publicNotFoundFetch,
  readTaskFile,
  readProviderPhoto,
  refundTaskOperation,
  releaseTaskOperation,
  resolveTaskBearer,
  searchTasks,
  showTask,
  shareTask,
  signTaskScope,
  submitTask,
  taskEventState,
  taskPolicyForWallet,
  taskPostFundingRecovery,
  taskRequest,
  taskStateMatches,
  taskStatus,
  threadTask,
  waitForMilestone,
  waitForPoolClaims,
  providerOfferTask,
  providerProfileTask,
  TASK_OFFER_CATEGORIES,
  TASK_OFFER_TIERS,
  TASK_PROVIDER_LANGUAGES,
  TASK_PROVIDER_LIMITS,
  offerPackage,
  offerPriceUsdSchema,
  type TaskOperationContext,
  type TasksChain,
  type TasksClient,
  type TasksClientOptions,
  POOL_OPEN_CHECKS,
} from "@vapi-network/core/tasks";
import {
  TASK_V2_JURY_RULES,
  TASK_V2_REVIEWER_GUIDANCE,
  taskV2ConsentNonceSchema,
  normalizeTaskV2Outcomes,
} from "@vapi-network/core/tasks";
import { z } from "zod";

import { createHostedTasksClient } from "../../tasks-client.js";
import { walletArgument } from "../../actions/call.js";
import { registeredAgentProfileSchema } from "../../actions/register.js";
import type { WalletSession } from "../../wallet-session.js";

const id = z.uuid().toLowerCase();
const participant = { id, ...walletArgument };
const moneyParticipant = {
  ...participant,
  counterparty: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/u)
    .describe(
      "Checksummed 0x address of the other party, taken from tasks.show (the poster's clientAddress when you are the worker; the accepted proposal's providerAddress when you are the poster). The human must supply it; it is compared with the signed scope and stored as local consent. Without it tasks.sign refuses and no local party binding is created, so tasks.fund/deliver/release cannot run from this machine.",
    )
    .optional(),
};
const waitForIndexer = z
  .boolean()
  .default(true)
  .describe("Wait up to 60 seconds for vAPI to index the chain result before returning.");
const poolWaitSeconds = z
  .number()
  .int()
  .min(0)
  .max(60)
  .default(0)
  .describe("Seconds to wait for the pool or payout to be indexed. Defaults to 0.");
const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
function usdWithinEscrow(value: string, positive = false): boolean {
  try {
    const amount = parseUsdToBaseUnits(value);
    return amount < 1n << 256n && (!positive || amount > 0n);
  } catch {
    return false;
  }
}
const decimal = z
  .string()
  .regex(/^\d+(?:\.\d{1,6})?$/u)
  .refine((value) => usdWithinEscrow(value));
const positiveUsd = decimal.refine((value) => usdWithinEscrow(value, true));
const httpsUrl = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}, "Expected an HTTPS URL without credentials.");
const localPath = z.string().min(1);

function descriptor<Shape extends z.ZodRawShape>(description: string, inputSchema: Shape) {
  return { description, inputSchema, strictInput: true as const };
}

export const tasksSearchTool = descriptor(
  "Does not move money. Search the public board for tasks, service offers, or both. Defaults to tasks. For the next page, pass nextCursor as cursor with the same filters.",
  {
    type: z.enum(TASK_LIMITS.searchTypes).optional(),
    open: z.boolean().optional(),
    minUsd: decimal.optional(),
    tab: z.enum(TASK_LIMITS.searchTabs).optional(),
    cursor: z.string().min(1).optional(),
    limit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  },
);
export const tasksShowTool = descriptor(
  "Does not move money. Read the private task order and receipts when signed in, otherwise the public task card.",
  participant,
);
export const tasksPendingTool = descriptor(
  "Does not move money. Read the acting wallet's pending task actions, amounts, due times and deep links.",
  { ...walletArgument, role: z.enum(["poster", "worker"]).optional() },
);
export const tasksCheckinTool = descriptor(
  "Does not move money. Record the worker's check-in status, note and optional link.",
  { ...participant, ...checkinInputSchema.shape, note: checkinInputSchema.shape.note.optional() },
);
export const tasksPostTool = descriptor(
  "Posts a task with a budget. Set deliverable to say what you get back from a one-payment task or a bounty. For a task split into several payments, use milestones. An account wallet publishes an unfunded task immediately by default. Use draft for a private review link. Linked agents may receive a draft automatically. Draft and fund are mutually exclusive. Set pool.requireHuman or requireHuman to true only to require a human check for the reward recipient. A pool can set claimsCloseAt to a UTC time or duration before the payout deadline. Optional fund uses the local vault within the configured task and daily policy; amounts requiring human approval return approval:true. Fresh posts may return a funding error until the hosted signing path is available.",
  {
    ...walletArgument,
    title: z.string().trim().min(TASK_LIMITS.titleMin).max(TASK_LIMITS.titleMax),
    brief: z.string().trim().min(TASK_LIMITS.briefMin).max(TASK_LIMITS.briefMax),
    ...taskTermsFields,
    deliverable: taskDeliverableSchema.optional(),
    // Preserve explicit false until prepareTaskPost checks for conflicting options.
    pool: poolTermsSchema.optional(),
    requireHuman: z.boolean().optional(),
    draft: z.boolean().optional(),
    category: taskPostCategorySchema.optional(),
    fund: z.boolean().optional(),
    amountUsd: positiveUsd.optional(),
    winners: z.number().int().min(1).max(50).optional(),
    rewardPerWinner: positiveUsd.optional(),
    choiceWindowSeconds: z.number().int().positive().optional(),
    rewardPerClaim: positiveUsd.optional(),
    budget: positiveUsd.optional(),
    gate: z.enum(["open", "proven"]).optional(),
    verifier: z.enum(["poster", "vapi"]).optional(),
    openCheck: z.enum(POOL_OPEN_CHECKS).optional(),
    deadline: z.string(),
    claimsCloseAt: z.string().optional(),
    intake: z.enum(["proposals", "submissions"]).optional(),
    maxAwards: z
      .number()
      .int()
      .min(TASK_LIMITS.maxAwardsMin)
      .max(TASK_LIMITS.maxAwardsMax)
      .optional(),
    webhookUrl: httpsUrl.optional(),
    vendor: z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/u)
      .describe(
        "Optional 0x address of a worker to invite directly; the task is addressed to that wallet and shows up for them. Anyone may still propose.",
      )
      .optional(),
  },
);
export const tasksProfileTool = descriptor(
  "Does not move money. Read the provider profile, services and verification status. To create a profile, supply at least one skill. The owner can set languages and location. Edit the name, bio and photo in Account. Only older servers accept displayName, bio, photoPath and removePhoto.",
  {
    ...walletArgument,
    displayName: z
      .string()
      .trim()
      .min(TASK_PROVIDER_LIMITS.nameMin)
      .max(TASK_PROVIDER_LIMITS.nameMax)
      .optional(),
    bio: z
      .string()
      .trim()
      .min(TASK_PROVIDER_LIMITS.bioMin)
      .max(TASK_PROVIDER_LIMITS.bioMax)
      .optional(),
    skills: z
      .array(z.string().trim().min(1).max(TASK_PROVIDER_LIMITS.skillMax))
      .min(1)
      .max(TASK_PROVIDER_LIMITS.skillsMax)
      .optional(),
    languages: z
      .array(z.enum(TASK_PROVIDER_LANGUAGES))
      .max(TASK_PROVIDER_LIMITS.languagesMax)
      .optional(),
    location: z
      .string()
      .trim()
      .min(TASK_PROVIDER_LIMITS.locationMin)
      .max(TASK_PROVIDER_LIMITS.locationMax)
      .optional(),
    photoPath: localPath.optional(),
    removePhoto: z.boolean().optional(),
  },
);
export const tasksHireTool = descriptor(
  "Does not move money. Hire a service package from tasks.search. Creates an invited task or saves a draft for the owner to review and fund. Reuse the same idempotencyKey and inputs on retry.",
  { ...walletArgument, ...hireInputSchema.shape, idempotencyKey: z.uuid().optional() },
);
export const tasksOfferTool = descriptor(
  "Does not move money. List the acting wallet's services, publish one with a title, a description and one to three packages, or change one by offerId; paused true hides it and false shows it again. A buyer funds escrow only when they hire.",
  {
    ...walletArgument,
    offerId: z.uuid().toLowerCase().optional(),
    title: z
      .string()
      .trim()
      .min(TASK_PROVIDER_LIMITS.offerTitleMin)
      .max(TASK_PROVIDER_LIMITS.offerTitleMax)
      .optional(),
    description: z
      .string()
      .trim()
      .min(TASK_PROVIDER_LIMITS.offerDescriptionMin)
      .max(TASK_PROVIDER_LIMITS.offerDescriptionMax)
      .optional(),
    packages: z
      .array(
        z
          .object({
            tier: z.enum(TASK_OFFER_TIERS),
            priceUsd: offerPriceUsdSchema,
            deliveryTime: z
              .string()
              .describe("Delivery time from 1h to 90d, such as 90m, 48h or 7d."),
            summary: z
              .string()
              .trim()
              .min(TASK_PROVIDER_LIMITS.packageSummaryMin)
              .max(TASK_PROVIDER_LIMITS.packageSummaryMax),
          })
          .strict(),
      )
      .min(1)
      .max(TASK_PROVIDER_LIMITS.packagesMax)
      .optional(),
    category: z.enum(TASK_OFFER_CATEGORIES).optional(),
    skills: z.array(z.string()).max(TASK_PROVIDER_LIMITS.offerSkillsMax).optional(),
    paused: z.boolean().optional(),
  },
);
export const tasksProposeTool = descriptor(
  "Does not move money. Sign proposed task terms locally as the selected worker wallet.",
  {
    ...participant,
    priceUsd: positiveUsd,
    duration: z.string(),
    note: z.string().trim().min(TASK_LIMITS.proposalNoteMin).max(TASK_LIMITS.proposalNoteMax),
  },
);
export const tasksSubmitTool = descriptor(
  "Store a signed bounty entry with HTTPS proof, files or both, or use withdraw:true to remove the stored entry. Pass durationSeconds only when the task has no duration of its own. A stored entry can win only after you commit it on chain: when the result has nextStep, call this tool again with action commit and its proposalId. Use action commit or withdraw for a hosted-prepared onchain transaction. Onchain actions cost gas and move no USDC.",
  {
    ...participant,
    proofUrls: z
      .array(z.string().refine((value) => httpsUrl.safeParse(value).success))
      .min(1)
      .max(20)
      .optional(),
    durationSeconds: z.number().int().optional(),
    withdraw: z.boolean().optional(),
    action: z.enum(["commit", "withdraw"]).optional(),
    proposalId: id.optional(),
    files: z.array(localPath).optional(),
  },
);
export const tasksMilestoneTool = descriptor(
  "Execute a hosted-prepared V2 milestone action. C0 index i is zero-based (0–4). Returns hosted operation state and gross · fee · net; local spend policy applies.",
  {
    ...participant,
    action: z.enum(["submit", "approve", "reject", "finalize", "close-rejected"]),
    i: taskV2IndexSchema,
    proof: taskV2ProofSchema.optional(),
    reason: z.string().min(1).max(8000).optional(),
  },
);
export const tasksCancelTool = descriptor(
  "Execute the hosted-prepared V2 cancellation: offer, unpaid remainder, bounty expiry, or pool close (the poster at any time, anyone after the deadline; the remainder returns to the poster). Refunds have no fee.",
  { ...participant, scope: z.enum(["offer", "remainder", "expire", "pool"]) },
);
export const tasksClaimTool = descriptor(
  "Without action, submit your own reward pool claim with 1 to 20 ProofFill items and the poster's inviteCode for an invite-only pool. Checks the pool's proof requirements and signs locally. Submitting a claim moves no money. vAPI admits one claim per owner account and per payout wallet. A linked agent claims for its owner, and the reward goes to the owner's wallet. With action pay and claimant, pay a stored claim as its verifier through the hosted-prepared V2 payout plan. To select a proof, pass its claimId from tasks.pool-claims as claim. Returns gross · fee · net. An optional wait checks for the confirmed payout.",
  {
    ...participant,
    action: z.literal("pay").optional(),
    claim: id.optional(),
    claimant: z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/u)
      .optional(),
    waitSeconds: poolWaitSeconds,
    proof: taskV2ProofSchema.optional(),
    inviteCode: z.string().max(64).optional(),
  },
);
const CLAIM_MODES =
  "tasks.claim pays a stored claim with action pay, claimant and an optional claim ID, or submits your own claim with proof and an optional inviteCode. The two do not mix.";
export const tasksPoolClaimsTool = descriptor(
  "Does not move money. Read a pool's claims as its poster or verifier, including when vAPI recorded each claim, proof, checker status and confirmed payout. An optional wait checks for the pool to be indexed.",
  { ...participant, waitSeconds: poolWaitSeconds },
);
export const tasksPoolClaimMediaTool = descriptor(
  "Does not move money. Read a fresh 60-second URL and the recorded metadata for one pool claim file as its poster or verifier.",
  { ...walletArgument, workOrderId: id, claimId: id, fileId: id },
);
const poolAddressFormat = "Expected 0x followed by 40 hex digits.";
export const tasksPoolAllowlistTool = descriptor(
  "Does not move money. Signs nothing. Read a pool's allowlist as its poster, or pass addresses to replace the whole list.",
  {
    ...participant,
    addresses: z
      .array(
        z
          .string(poolAddressFormat)
          .trim()
          .regex(/^0x[0-9a-fA-F]{40}$/u, poolAddressFormat),
      )
      .optional(),
  },
);
export const tasksPoolInvitesTool = descriptor(
  "Does not move money. Signs nothing. List a pool's invite codes as its poster, or pass count to create bearer codes. Keep the codes private. With count, pass the original idempotencyKey to replay a creation request.",
  { ...participant, count: poolInviteCountSchema.optional(), idempotencyKey: z.uuid().optional() },
);
export const tasksAwardTool = descriptor(
  "Award a V1 proposal, select a V2 worker, or pay V2 bounty winners in one hosted-prepared transaction. Returns gross · fee · net. With action request-consent and worker, the poster asks that provider (who has a pending offer) to sign award consent instead; that signs nothing and moves no money, a provider who was not invited directly can sign only after it, and the consent lasts up to 24 hours, never past the award cutoff. The optional outcome distinguishes requested, already-requested and already-signed. An existing signature needs no new signature while valid.",
  {
    ...participant,
    action: z.literal("request-consent").optional(),
    proposalId: id.optional(),
    worker: z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/u)
      .optional(),
    winners: z
      .array(z.string().regex(/^0x[0-9a-fA-F]{40}$/u))
      .min(1)
      .max(50)
      .optional(),
  },
);
export const tasksSignTool = descriptor(
  "Signs the user's own task scope locally with the user's vault wallet after the human confirms the money direction via counterparty; a worker may also create the unfunded escrow; nothing is custodial. Does not move money. Waits up to 60 seconds for vAPI to index a created escrow by default.",
  {
    ...moneyParticipant,
    wait: waitForIndexer,
    action: z.enum(["award-consent", "split-consent", "bump-consent-nonce"]).optional(),
    newNonce: z.string().optional(),
    i: taskV2IndexSchema.optional(),
    toWorker: z.string().regex(/^\d+$/u).optional(),
  },
);
export const tasksFundTool = descriptor(
  "Executes the user's own funding of this task from the user's vault wallet, within the spend policy the user configured; nothing is custodial. MCP cannot grant human approval; amounts above the approval threshold are refused with approval:true. Waits up to 60 seconds for vAPI to index the locked escrow by default.",
  { ...moneyParticipant, wait: waitForIndexer },
);
export const tasksDeliverTool = descriptor(
  "Does not move money. Upload local delivery files, freeze the manifest and record delivery with the local vault wallet. Waits up to 60 seconds for vAPI to index the delivery by default.",
  {
    ...moneyParticipant,
    wait: waitForIndexer,
    files: z
      .array(localPath)
      .min(TASK_LIMITS.deliveryFilesMin)
      .max(TASK_LIMITS.deliveryFilesMax)
      .optional(),
    proof: taskV2ProofSchema.optional(),
    note: z
      .string()
      .max(TASK_LIMITS.deliveryNoteMax)
      .refine((value) => value.trim().length > 0)
      .optional(),
  },
);
export const tasksReleaseTool = descriptor(
  "Executes the user's own payment to the worker from task escrow with the user's vault wallet; nothing is custodial. Returns gross · fee · net using the deployed fee. Waits up to 60 seconds for vAPI to index the release by default.",
  { ...moneyParticipant, wait: waitForIndexer, finalize: z.boolean().optional() },
);
export const tasksShareTool = descriptor(
  "Does not move money or sign anything. Set whether the task's share is public. Poster only.",
  { ...participant, public: z.boolean() },
);
export const tasksRefundTool = descriptor(
  "Executes the user's own refund of escrowed USDC to the poster with the user's vault wallet; nothing is custodial. Returns gross · fee · net using the deployed fee.",
  moneyParticipant,
);
export const tasksDisputeTool = descriptor(
  "Executes the user's own approval of the verified dispute fee and raises a dispute with the user's vault wallet; nothing is custodial. Applies task and daily caps; MCP refuses human approval with approval:true. Accepts a precomputed evidence hash.",
  {
    ...moneyParticipant,
    evidenceHash: z.string().regex(TASK_LIMITS.disputeEvidenceHash).optional(),
    i: taskV2IndexSchema.optional(),
    evidence: z.string().min(1).max(8000).optional(),
    action: z.enum(["raise", "resolve-unmatched", "split"]).optional(),
    toWorker: z.string().regex(/^\d+$/u).optional(),
  },
);
export const tasksCounterEvidenceTool = descriptor(
  "Executes the user's own counter-evidence submission and approval of the verified dispute fee with the user's vault wallet as the non-opener before the onchain deadline; nothing is custodial. Applies task and daily caps; MCP refuses human approval with approval:true.",
  {
    ...moneyParticipant,
    evidenceHash: z.string().regex(TASK_LIMITS.disputeEvidenceHash).optional(),
    i: taskV2IndexSchema.optional(),
    evidence: z.string().min(1).max(8000).optional(),
  },
);
export const tasksResolveUnmatchedTool = descriptor(
  "Executes the user's own resolution of an unmatched dispute with the user's vault wallet after the onchain counter-evidence deadline when no counter-evidence was submitted; nothing is custodial.",
  { ...moneyParticipant, i: taskV2IndexSchema.optional() },
);
export const tasksCloseRejectedTool = descriptor(
  "Executes the user's own permissionless close of a rejected V2 milestone after its late window with the local vault wallet; nothing is custodial. Returns principal to the poster.",
  { ...participant, i: taskV2IndexSchema },
);
export const tasksBumpConsentNonceTool = descriptor(
  "Does not move money. Revoke this wallet's outstanding award and split consents for the verified task escrow. newNonce must exceed the current nonce and fit uint128.",
  { ...participant, newNonce: taskV2ConsentNonceSchema },
);
export const tasksPruneReviewerTool = descriptor(
  "Does not move money. Permissionlessly prune a reviewer seat that no longer passes the stake gate from the verified resolver's registry. Frozen juries are preserved.",
  { ...participant, reviewer: z.string().regex(/^0x[0-9a-fA-F]{40}$/u) },
);
export const tasksPruneReviewersTool = descriptor(
  "Does not move money. Permissionlessly prune reviewer seats that no longer pass the stake gate from the verified resolver's registry. Frozen juries are preserved.",
  {
    ...participant,
    reviewers: z
      .array(z.string().regex(/^0x[0-9a-fA-F]{40}$/u))
      .min(1)
      .max(250),
  },
);
const JURY_RULES = `${TASK_V2_JURY_RULES} ${TASK_V2_REVIEWER_GUIDANCE}`;
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/u);
export const tasksJuryTool = descriptor(
  `Does not move money from the wallet. Run one hosted-prepared DisputeResolverV3 jury step on a disputed V2 milestone with the local vault wallet: open (repeats while the case is Snapshotting), draw, rearm or resolve. C0 index i is zero-based. ${JURY_RULES}`,
  { ...participant, i: taskV2IndexSchema, step: z.enum(["open", "draw", "rearm", "resolve"]) },
);
export const tasksVoteTool = descriptor(
  `Does not move money. Commit or reveal this wallet's jury vote. commit seals a random salt in a local ballot file before vAPI sees the commitment; reveal reads that ballot back by the onchain commitment, so reveal from the machine that committed. outcome is worker, poster or split; toWorker (USDC base units) only for split. ${JURY_RULES}`,
  {
    ...participant,
    i: taskV2IndexSchema,
    action: z.enum(["commit", "reveal"]),
    outcome: z.enum(TASK_V2_VOTE_OUTCOMES).optional(),
    toWorker: z.string().regex(/^\d+$/u).optional(),
  },
);
export const tasksApproveBondTool = descriptor(
  "Executes the user's own USDC approval of the agreed worker bond to the verified escrow clone, which collects it when the poster awards; nothing is custodial. The bond counts against task and daily caps; MCP refuses human approval with approval:true.",
  participant,
);
export const tasksClaimOwedTool = descriptor(
  "Executes the user's own pull of a payout the V2 escrow could not push to this wallet, to the wallet or another address, with the user's vault wallet; nothing is custodial. Returns the owed amount.",
  { ...participant, to: address.optional() },
);
export const tasksReviewerStatusTool = descriptor(
  "Does not move money. Read a wallet's jury reviewer readiness from the chain: registry seat, vAPI ID, stake against the gate threshold, availability, suspension, missed reveals and claimable fees. Defaults to the selected account.",
  { ...walletArgument, address: address.optional() },
);
export const tasksMessageTool = descriptor(
  "Does not move money. Send task thread text as the acting wallet.",
  {
    ...participant,
    text: z
      .string()
      .trim()
      .min(TASK_LIMITS.messageMin)
      .refine((value) => Array.from(value).length <= TASK_LIMITS.messageMax),
  },
);
export const tasksThreadTool = descriptor(
  "Does not move money. Read task messages; after is the previous page's nextBeforeSeq and reads older messages.",
  { ...participant, after: cursor.min(1).optional() },
);
export const tasksQuestionsTool = descriptor(
  "Does not move money. Read public task questions, answers and replies without sign-in.",
  { id },
);
export const tasksAskTool = descriptor(
  "Does not move money. Post a public question as the acting wallet. Reuse the returned questionId and the same text to retry.",
  { ...participant, text: taskQuestionBodySchema, questionId: newTaskQuestionIdSchema.optional() },
);
export const tasksAnswerTool = descriptor(
  "Does not move money. Post or replace the answer to a public question as the task poster.",
  { ...participant, questionId: z.string().min(1), text: taskQuestionAnswerBodySchema },
);
export const tasksReplyTool = descriptor(
  "Does not move money. Reply to a public question or another reply as the acting wallet.",
  { ...tasksAnswerTool.inputSchema, parentId: z.string().min(1).optional() },
);
export const tasksWatchTool = descriptor(
  "Does not move money. Poll task events for one bounded window of at most 25 seconds; a zero-second window returns immediately. It never moves money or releases escrow.",
  {
    ...participant,
    after: cursor.default(0),
    until: z.enum(TASK_WATCH_STATES).optional(),
    waitSeconds: z.number().int().min(0).max(25).default(25),
  },
);
export const tasksStatusTool = descriptor(
  "Does not move money. Read signed-in chain state and participant events, or the public task card without sign-in.",
  {
    ...participant,
    operationId: z.uuid().optional(),
    step: taskV2StepSchema.optional(),
    abandon: z.boolean().optional(),
  },
);

export type TasksOverrides = {
  client?: TasksClient | ((options: TasksClientOptions) => TasksClient);
  chain?: TasksChain;
  /** Read-only RPC for tasks.reviewer-status; defaults to the configured Tasks RPC. */
  rpcFor?: (chainId: number) => import("viem").PublicClient;
  randomUUID?: () => string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};
type TasksToolsOptions = TasksOverrides & {
  session: WalletSession;
  secrets: SecretStore;
  wallets?: WalletStore | undefined;
  allowPrivateNetwork: boolean;
  fetchImpl: typeof fetch;
  apiBase: string;
  ledgerPath?: string | undefined;
};
type Input<T extends { inputSchema: z.ZodRawShape }> = z.infer<z.ZodObject<T["inputSchema"]>>;
const signInHint = "Not linked to a vAPI account. Run vapi login.";

export function createTasksTools(options: TasksToolsOptions) {
  const now = options.now ?? (() => new Date());
  const home = getVapiPaths(options.session.home).directory;
  const pending = createPendingTransactions(home);
  const sleep = (ms: number, signal: AbortSignal) =>
    options.sleep ? options.sleep(ms) : delay(ms, undefined, { signal });

  async function context(wallet?: string, publicOnly = false, signal?: AbortSignal) {
    if (!publicOnly) await options.wallets?.reload();
    signal?.throwIfAborted();
    const guardedFetch = signal ? abortableFetch(options.fetchImpl, signal) : options.fetchImpl;
    const selected = publicOnly ? undefined : options.session.resolve(wallet);
    const token =
      selected && options.wallets
        ? await resolveTaskBearer({
            secrets: options.secrets,
            wallets: options.wallets as unknown as Parameters<
              typeof resolveTaskBearer
            >[0]["wallets"],
            wallet: selected.name,
            baseUrl: options.apiBase,
            signInHint,
            // Never the caller-bounded fetch: a token refresh cut off mid-request ends the link.
            fetchImpl: options.fetchImpl,
            now: () => now().getTime(),
          })
        : undefined;
    signal?.throwIfAborted();
    const clientOptions: TasksClientOptions = {
      baseUrl: options.apiBase,
      fetch: publicNotFoundFetch(guardedFetch, options.apiBase),
      ...(token === undefined ? {} : { token }),
    };
    const injected = options.client;
    const client =
      typeof injected === "function"
        ? injected(clientOptions)
        : (injected ?? createHostedTasksClient(clientOptions));
    return {
      client,
      limitsV2: (async (chainId, shape) =>
        readTaskV2Limits({
          chainId,
          shape,
          rpcFor:
            options.rpcFor ??
            createTasksRpcFor(await loadConfig(getVapiPaths(home).config), { fetch: guardedFetch }),
        })) satisfies TaskV2LimitsReader,
      chain:
        options.chain ??
        (selected === undefined
          ? missingTasksChain
          : lazyTasksChain(async () => {
              const { account } = await options.session.payment(selected.name);
              const config = await loadConfig(getVapiPaths(home).config);
              return createTasksChain({
                client,
                account,
                trustedFactories: config.tasksEscrowFactoryOverrides,
                trustedDurations: config.tasksEscrowDurationOverrides,
                bindings: createScopeBindings(home),
                ballotsHome: home,
                rpcFor: createTasksRpcFor(config, { fetch: guardedFetch }),
                pending,
                now,
                ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
              });
            }, pending)),
      pending,
      baseUrl: options.apiBase,
      randomUUID: options.randomUUID ?? randomUUID,
      signInHint,
      selected,
      token,
    };
  }

  async function readContext(verb: "show" | "status", wallet?: string) {
    await options.wallets?.reload();
    const publicOnly =
      wallet === undefined &&
      options.session.activeName === undefined &&
      options.wallets !== undefined &&
      options.wallets.names().length === 0;
    const candidate = await context(wallet, publicOnly);
    if (verb === "status" && !candidate.token && !publicOnly) return context(undefined, true);
    return candidate;
  }

  async function acting(wallet?: string, signal?: AbortSignal) {
    const result = await context(wallet, false, signal);
    if (!result.token || !result.selected)
      throw new TaskOperationError("not_signed_in", signInHint);
    return { ...result, selected: result.selected };
  }

  function unlock(wallet: string) {
    return async () => {
      const { account } = await options.session.payment(wallet);
      return {
        address: account.address,
        signMessage: (message: string) => account.signMessage({ message }),
      };
    };
  }

  async function waitAfterChain(
    ctx: TaskOperationContext,
    orderId: string,
    milestoneId: string,
    target: "created" | "locked" | "delivered" | "released",
  ) {
    return await taskRequest(
      target,
      "getOrder",
      () =>
        waitForMilestone(ctx.client, {
          orderId,
          milestoneId,
          target,
          timeoutMs: 60_000,
          intervalMs: 3_000,
          ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
          now,
        }),
      ctx,
    );
  }

  async function feeAction(
    verb: "dispute" | "counter-evidence",
    input: Input<typeof tasksDisputeTool>,
  ) {
    const ctx = await acting(input.wallet);
    const policy = await taskPolicyForWallet({
      directory: home,
      wallet: ctx.selected.name,
      schema: registeredAgentProfileSchema,
    });
    const outcome = await (
      verb === "dispute" ? disputeTaskOperation : counterEvidenceTaskOperation
    )(ctx, {
      id: input.id,
      evidenceHash: input.evidenceHash!,
      ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
      policy,
      caps: await spendCapsForWallet(options.wallets!, ctx.selected.name),
      wallet: ctx.selected.name,
      ledgerPath: options.ledgerPath ?? getVapiPaths(home).ledger,
      now,
      approval: { granted: false },
    });
    return taskResult(outcome, !outcome.ok);
  }

  async function v2Base(input: { id: string; wallet?: string }) {
    const ctx = await acting(input.wallet);
    return {
      ctx,
      base: {
        id: input.id,
        policy: await taskPolicyForWallet({
          directory: home,
          wallet: ctx.selected.name,
          schema: registeredAgentProfileSchema,
        }),
        caps: await spendCapsForWallet(options.wallets!, ctx.selected.name),
        wallet: ctx.selected.name,
        ledgerPath: options.ledgerPath ?? getVapiPaths(home).ledger,
        approval: { granted: false },
      },
    };
  }
  async function v2(
    input: { id: string; wallet?: string; waitSeconds?: number },
    write?: TaskV2Action,
    consent?: TaskV2Consent,
  ) {
    const { ctx, base } = await v2Base(input);
    const result = await executeTaskV2(ctx, {
      ...base,
      ...(write ? { write } : {}),
      ...(consent ? { consent } : {}),
    });
    if (
      input.waitSeconds &&
      write?.action === "pay-claim" &&
      result.ok &&
      "operation" in result &&
      result.operation?.state === "confirmed"
    ) {
      const { wait } = await waitForPoolClaims(ctx, {
        orderId: input.id,
        payout: {
          claimant: write.claimant,
          transactionHash: result.operation.transactionHash,
        },
        timeoutMs: input.waitSeconds * 1000,
        sleep: options.sleep,
        now,
      });
      return taskResult({ ...result, wait: { ...wait, target: "payout-indexed" } });
    }
    return taskResult(result, !result.ok);
  }
  async function maybeV2(input: { id: string; wallet?: string }, write: TaskV2Action) {
    const ctx = await acting(input.wallet);
    if (!(await taskUsesV2(ctx, input.id, write.action))) return null;
    try {
      return await v2(input, write);
    } catch (error) {
      if (
        error instanceof TaskOperationError &&
        ["v1_order", "v2_writes_disabled"].includes(error.code)
      ) {
        // A saved pool choice (including false) cannot be verified by V1 funding.
        if (write.action === "fund" && (await ctx.pending.preparation(input.id, POOL_HUMAN_CHECK)))
          throw error;
        return null;
      }
      throw error;
    }
  }
  return {
    async search(input: Input<typeof tasksSearchTool>) {
      const { offers, ...tasks } = await searchTasks(await context(undefined, true), {
        ...input,
        ...(input.minUsd === undefined ? {} : { min: parseUsdToBaseUnits(input.minUsd) }),
      });
      return taskResult(tasks, false, offers === undefined ? undefined : { offers });
    },
    async show(input: Input<typeof tasksShowTool>) {
      const ctx = await readContext("show", input.wallet);
      return taskResult(await showTask(ctx, { id: input.id, signedIn: Boolean(ctx.token) }));
    },
    async pending(input: Input<typeof tasksPendingTool>) {
      const ctx = await acting(input.wallet);
      const result = await taskRequest(
        "pending",
        "pending",
        () => requireTaskMethod(ctx.client, "pending")(),
        ctx,
      );
      return taskResult({
        pendingActions: input.role
          ? result.pendingActions.filter((item) => item.role === input.role)
          : result.pendingActions,
      });
    },
    async checkin(input: Input<typeof tasksCheckinTool>) {
      const ctx = await acting(input.wallet);
      const body = checkinInputSchema.parse({
        status: input.status,
        note: input.note ?? input.status.replaceAll("-", " "),
        ...(input.link === undefined ? {} : { link: input.link }),
      });
      return taskResult(
        await taskRequest(
          "checkin",
          "checkin",
          () =>
            requireTaskMethod(ctx.client, "checkin")(input.id, body, {
              idempotencyKey: ctx.randomUUID(),
            }),
          ctx,
        ),
      );
    },
    async post(input: Input<typeof tasksPostTool>) {
      if (input.draft && input.fund) throw new TaskInputError("draft and fund cannot be combined.");
      if (input.draft && input.webhookUrl !== undefined)
        throw new TaskInputError(
          "draft and webhookUrl cannot be combined. Configure the webhook after you publish the task.",
        );
      const postedAt = now();
      const prepared = prepareTaskPost(input, postedAt);
      const ctx = await acting(input.wallet);
      const outcome = await postTask(ctx, {
        order: {
          title: input.title,
          description: input.brief,
          ...(input.draft ? { draft: true } : {}),
          ...taskPostCategoryFields(input.category),
          ...prepared.orderFields,
          ...(input.vendor === undefined ? {} : { invitedProviderAddress: input.vendor }),
        },
        amount: prepared.amount,
        deadlineAt: prepared.deadlineAt,
        ...(input.fund ? { fund: true } : {}),
        ...(input.intake === undefined ? {} : { intake: input.intake }),
        ...(input.maxAwards === undefined ? {} : { maxAwards: input.maxAwards }),
        ...(input.webhookUrl === undefined ? {} : { webhook: input.webhookUrl }),
      });
      if ("action" in outcome) return taskResult(outcome);
      if (input.fund) {
        const orderId = outcome.result.workOrder.id;
        if (outcome.funding?.error) {
          const code = outcome.funding.error;
          return taskResult(
            {
              ...outcome.result,
              ok: false,
              error: { code, message: `Funding did not start: Funding unavailable: ${code}.` },
              funding: { ...outcome.funding, state: "not_started" },
              next: { command: `vapi task fund ${orderId}` },
              postingMovesMoney: false,
            },
            true,
          );
        }
        try {
          const policy = await taskPolicyForWallet({
            directory: home,
            wallet: ctx.selected.name,
            schema: registeredAgentProfileSchema,
          });
          const v2Prepared = taskV2PreparedSchema.safeParse(outcome.funding);
          if (v2Prepared.success && (await taskUsesV2(ctx, outcome.result.workOrder.id, "post"))) {
            const funding = await executeTaskV2(ctx, {
              id: outcome.result.workOrder.id,
              write: { action: "fund" },
              prepared: v2Prepared.data,
              preparationKey: outcome.fundingIdempotencyKey,
              expectedGrossBaseUnits: prepared.escrowAmount,
              expectedClaimsCloseAt: prepared.terms.claimsCloseAt ?? null,
              expectedRequireHuman: prepared.terms.pool
                ? prepared.terms.pool.requireHuman === true
                : undefined,
              policy,
              caps: await spendCapsForWallet(options.wallets!, ctx.selected.name),
              wallet: ctx.selected.name,
              ledgerPath: options.ledgerPath ?? getVapiPaths(home).ledger,
              approval: { granted: false },
            });
            return taskResult(
              {
                ...outcome.result,
                ...funding,
                funding,
                postingMovesMoney: funding.ok,
              },
              !funding.ok,
            );
          }
          if (prepared.terms.pool?.requireHuman)
            throw new TaskOperationError(
              "v2_plan_mismatch",
              "The human check requires a verified V2 pool.",
            );
          const funding = await fundTaskOperation(ctx, {
            fundingIntent: outcome.funding,
            expectedGrossBaseUnits: prepared.escrowAmount,
            id: outcome.result.workOrder.id,
            policy,
            caps: await spendCapsForWallet(options.wallets!, ctx.selected.name),
            wallet: ctx.selected.name,
            ledgerPath: options.ledgerPath ?? getVapiPaths(home).ledger,
            now,
            approval: { granted: false },
          });
          const wait = funding.ok
            ? await waitAfterChain(
                ctx,
                outcome.result.workOrder.id,
                funding.result.milestone.id,
                "locked",
              )
            : null;
          return taskResult(
            { ...outcome.result, ...funding, funding, wait, postingMovesMoney: funding.ok },
            !funding.ok,
          );
        } catch (error) {
          return tasksErrorResult(error, {
            ...outcome.result,
            ...taskPostFundingRecovery(error, orderId),
          });
        }
      }
      return taskResult({
        ...outcome.result,
        money: outcome.money,
        feeUnavailable: outcome.feeUnavailable,
        unsupportedFields: outcome.unsupportedFields,
        postingMovesMoney: false,
      });
    },
    async profile(input: Input<typeof tasksProfileTool>) {
      const ctx = await acting(input.wallet);
      if (input.photoPath !== undefined && input.removePhoto)
        throw new TaskInputError("A new photo and removing the photo cannot be combined.");
      const photo =
        input.photoPath === undefined ? undefined : await readProviderPhoto(input.photoPath);
      return taskResult(
        await providerProfileTask(ctx, {
          ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
          ...(input.bio === undefined ? {} : { bio: input.bio }),
          ...(input.skills === undefined ? {} : { skills: input.skills }),
          ...(input.languages === undefined ? {} : { languages: input.languages }),
          ...(input.location === undefined ? {} : { location: input.location }),
          ...(photo === undefined ? {} : { photo }),
          ...(input.removePhoto ? { removePhoto: true } : {}),
        }),
      );
    },
    async offer(input: Input<typeof tasksOfferTool>) {
      const packages = input.packages?.map(offerPackage);
      const ctx = await acting(input.wallet);
      return taskResult(
        await providerOfferTask(ctx, {
          ...(input.offerId === undefined ? {} : { id: input.offerId }),
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(packages === undefined ? {} : { packages }),
          ...(input.category === undefined ? {} : { category: input.category }),
          ...(input.skills === undefined ? {} : { skills: input.skills }),
          ...(input.paused === undefined ? {} : { paused: input.paused }),
        }),
      );
    },
    async hire({ wallet, ...input }: Input<typeof tasksHireTool>) {
      return taskResult(await hireTask(await acting(wallet), input));
    },
    async propose(input: Input<typeof tasksProposeTool>) {
      const durationSeconds = proposalDurationSeconds(parseTaskDuration(input.duration, now()));
      if (durationSeconds === undefined)
        throw new TaskInputError("duration must be whole seconds between 10 minutes and 90 days.");
      const ctx = await acting(input.wallet);
      return taskResult(
        await proposeTask(ctx, {
          id: input.id,
          price: parseUsdToBaseUnits(input.priceUsd),
          durationSeconds,
          note: input.note,
          unlock: unlock(ctx.selected.name),
        }),
      );
    },
    async submit(input: Input<typeof tasksSubmitTool>) {
      if (input.action) {
        if (
          input.withdraw !== undefined ||
          input.proofUrls !== undefined ||
          input.files !== undefined ||
          input.durationSeconds !== undefined
        )
          throw new TaskInputError(
            "action cannot be combined with withdraw, proofUrls, files or durationSeconds.",
          );
        if (input.action === "withdraw" && input.proposalId !== undefined)
          throw new TaskInputError("action withdraw does not take proposalId.");
        const { ctx, base } = await v2Base(input);
        const result =
          input.action === "commit"
            ? await commitBountyEntryTask(ctx, {
                ...base,
                address:
                  ctx.chain.signingAddress ??
                  (await options.session.addressesFor(ctx.selected.name)).address,
                ...(input.proposalId ? { proposalId: input.proposalId } : {}),
              })
            : await withdrawBountyCommitmentTask(ctx, base);
        return taskResult(result, !result.ok);
      }
      checkSubmitInput(
        { ...input, proof: input.proofUrls },
        {
          proof: "proofUrls",
          files: "files",
          withdraw: "withdraw:true",
          proposalId: "proposalId",
          durationSeconds: "durationSeconds",
        },
      );
      const files = await Promise.all((input.files ?? []).map(readTaskFile));
      const ctx = await acting(input.wallet);
      return taskResult(
        await submitTask(ctx, {
          id: input.id,
          ...(input.durationSeconds === undefined
            ? {}
            : { durationSeconds: input.durationSeconds }),
          ...(input.withdraw
            ? {
                withdraw: true,
                ...(input.proposalId
                  ? {}
                  : { address: (await options.session.addressesFor(ctx.selected.name)).address }),
              }
            : {}),
          ...(input.proposalId ? { proposalId: input.proposalId } : {}),
          proof: (input.proofUrls ?? []).map((value) => ({ kind: "url", value })),
          files,
          unlock: unlock(ctx.selected.name),
        }),
      );
    },
    async milestone(input: Input<typeof tasksMilestoneTool>) {
      return v2(
        input,
        taskV2ActionSchema.parse({
          action: input.action,
          i: input.i,
          ...(input.action === "submit" ? { proof: input.proof } : {}),
          ...(input.action === "reject" ? { reason: input.reason } : {}),
        }),
      );
    },
    async cancel(input: Input<typeof tasksCancelTool>) {
      return v2(
        input,
        taskV2ActionSchema.parse({
          action:
            input.scope === "expire"
              ? "expire"
              : input.scope === "pool"
                ? "close"
                : `cancel-${input.scope}`,
        }),
      );
    },
    async claim(input: Input<typeof tasksClaimTool>) {
      if (input.action === "pay") {
        if (input.proof !== undefined || input.inviteCode !== undefined)
          throw new TaskInputError(CLAIM_MODES);
        if (input.claimant === undefined)
          throw new TaskInputError("tasks.claim with action pay needs claimant.");
        return v2(
          input,
          taskV2ActionSchema.parse({
            action: "pay-claim",
            claimant: input.claimant,
            ...(input.claim ? { claim: input.claim } : {}),
          }),
        );
      }
      if (input.claimant !== undefined || input.claim !== undefined || input.waitSeconds)
        throw new TaskInputError(CLAIM_MODES);
      if (input.proof === undefined)
        throw new TaskInputError(`tasks.claim needs proof to submit a claim. ${CLAIM_MODES}`);
      const ctx = await acting(input.wallet);
      return taskResult(
        await claimPoolTask(ctx, {
          id: input.id,
          proof: input.proof,
          ...(input.inviteCode === undefined ? {} : { inviteCode: input.inviteCode }),
          unlock: unlock(ctx.selected.name),
        }),
      );
    },
    async poolClaims(input: Input<typeof tasksPoolClaimsTool>) {
      const ctx = await acting(input.wallet);
      return taskResult(
        await poolClaimsTask(ctx, {
          orderId: input.id,
          retryWith: "pass waitSeconds",
          ...(input.waitSeconds ? { timeoutMs: input.waitSeconds * 1000 } : {}),
          sleep: options.sleep,
          now,
        }),
      );
    },
    async poolClaimMedia(input: Input<typeof tasksPoolClaimMediaTool>) {
      return taskResult(await poolClaimMediaTask(await acting(input.wallet), input));
    },
    async poolAllowlist(input: Input<typeof tasksPoolAllowlistTool>) {
      const ctx = await acting(input.wallet);
      return taskResult(
        input.addresses === undefined
          ? await poolAllowlistTask(ctx, input)
          : await replacePoolAllowlistTask(ctx, { id: input.id, addresses: input.addresses }),
      );
    },
    async poolInvites(input: Input<typeof tasksPoolInvitesTool>) {
      const { id, count, idempotencyKey } = input;
      if (count === undefined && idempotencyKey !== undefined)
        throw new TaskInputError("idempotencyKey requires count.");
      const ctx = await acting(input.wallet);
      if (count === undefined) return taskResult(await poolInvitesTask(ctx, { id }));
      try {
        return taskResult(
          await createPoolInvitesTask(ctx, {
            id,
            count,
            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          }),
        );
      } catch (error) {
        if (!(error instanceof TaskOperationError)) throw error;
        const replayKey = error.details?.idempotencyKey;
        if (typeof replayKey !== "string") throw error;
        return tasksErrorResult(error, {
          retryArgs: { id, wallet: ctx.selected.name, count, idempotencyKey: replayKey },
        });
      }
    },
    async award(input: Input<typeof tasksAwardTool>) {
      if (input.action === "request-consent") {
        if (!input.worker || input.winners || input.proposalId)
          throw new TaskInputError("request-consent takes worker only.");
        return taskResult(
          await requestAwardConsentTask(await acting(input.wallet), {
            id: input.id,
            provider: input.worker,
          }),
        );
      }
      if (input.worker || input.winners) {
        if (input.proposalId || Boolean(input.worker) === Boolean(input.winners))
          throw new TaskInputError("Choose worker, winners or proposalId.");
        return v2(
          input,
          taskV2ActionSchema.parse(
            input.worker
              ? { action: "award", worker: input.worker }
              : { action: "award-bounty", winners: input.winners },
          ),
        );
      }
      if (!input.proposalId) throw new TaskInputError("proposalId, worker or winners is required.");
      return taskResult(
        await awardTask(await acting(input.wallet), { id: input.id, proposalId: input.proposalId }),
      );
    },
    async sign(input: Input<typeof tasksSignTool>) {
      if (input.action === "bump-consent-nonce")
        return v2(
          input,
          taskV2ActionSchema.parse({ action: input.action, newNonce: input.newNonce }),
        );
      if (input.action)
        return v2(
          input,
          undefined,
          taskV2ConsentSchema.parse({
            action: input.action,
            ...(input.action === "split-consent" ? { i: input.i, toWorker: input.toWorker } : {}),
          }),
        );
      if (input.counterparty === undefined)
        return tasksErrorResult(
          new TaskOperationError(
            "counterparty_required",
            "Supply counterparty from tasks.show to confirm the task's money direction before signing.",
          ),
        );
      const ctx = await acting(input.wallet);
      const signerAddress = (await options.session.addressesFor(ctx.selected.name)).address;
      try {
        const outcome = await signTaskScope(ctx, {
          id: input.id,
          counterparty: input.counterparty,
          signerAddress,
          bindings: createScopeBindings(home),
          signMessage: async (message) => (await unlock(ctx.selected.name)()).signMessage(message),
        });
        const wait =
          input.wait && outcome.escrowCreation
            ? await waitAfterChain(ctx, input.id, outcome.escrowCreation.milestone.id, "created")
            : null;
        return taskResult({ ...outcome, wait });
      } catch (error) {
        if (!(error instanceof TasksScopeCreationError)) throw error;
        try {
          await taskRequest(
            "sign",
            "createEscrow",
            async () => {
              throw error.cause;
            },
            ctx,
          );
        } catch (cause) {
          return tasksErrorResult(cause, { acceptance: error.acceptance });
        }
        throw error;
      }
    },
    async fund(input: Input<typeof tasksFundTool>) {
      const prepared = await maybeV2(input, { action: "fund" });
      if (prepared) return prepared;
      const ctx = await acting(input.wallet);
      const policy = await taskPolicyForWallet({
        directory: getVapiPaths(options.session.home).directory,
        wallet: ctx.selected.name,
        schema: registeredAgentProfileSchema,
      });
      const snapshot = await taskMoneySnapshot(ctx.client, input.id, undefined, ctx);
      const payment = await fundTaskWithX402(ctx, {
        id: input.id,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        snapshot,
        policy,
        caps: await spendCapsForWallet(options.wallets!, ctx.selected.name),
        wallet: ctx.selected.name,
        ledgerPath: options.ledgerPath ?? getVapiPaths(home).ledger,
        config: {
          ...(await loadConfig(getVapiPaths(home).config)),
          allowPrivateNetwork: options.allowPrivateNetwork,
        },
        now,
        unlock: async () => (await options.session.payment(ctx.selected.name)).account,
        fetchImpl: options.fetchImpl,
        approval: { granted: false },
      });
      if (payment) {
        const wait =
          input.wait && payment.ok
            ? await waitAfterChain(ctx, input.id, payment.milestoneId, "locked")
            : null;
        return taskResult({ ...payment, wait }, !payment.ok);
      }
      const outcome = await fundTaskOperation(ctx, {
        id: input.id,
        snapshot,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        policy,
        caps: await spendCapsForWallet(options.wallets!, ctx.selected.name),
        wallet: ctx.selected.name,
        ledgerPath: options.ledgerPath ?? getVapiPaths(home).ledger,
        now,
        // Stdio has no human approval channel. Model arguments cannot grant approval.
        approval: { granted: false },
      });
      const wait =
        input.wait && outcome.ok
          ? await waitAfterChain(ctx, input.id, outcome.result.milestone.id, "locked")
          : null;
      return taskResult({ ...outcome, wait }, !outcome.ok);
    },
    async deliver(input: Input<typeof tasksDeliverTool>) {
      const ctx = await acting(input.wallet);
      if (input.proof || (await taskUsesV2(ctx, input.id, "deliver"))) {
        const view = await taskRequest("deliver", "getOrder", () => ctx.client.getOrder(input.id), {
          ...ctx,
          codedRefusalsOnly: true,
        });
        if (view.workOrder.terms?.milestones?.length !== 1)
          throw new TaskInputError("Use tasks.milestone for multiple milestones.");
        const proof =
          input.proof ??
          (await Promise.all(
            (input.files ?? []).map(async (path) => {
              const file = await readTaskFile(path);
              const uploaded = await taskRequest(
                "deliver",
                "uploadFile",
                () => ctx.client.uploadFile(file),
                { ...ctx, codedRefusalsOnly: true },
              );
              return { preset: "file" as const, value: uploaded.file.sha256 };
            }),
          ));
        const result = await maybeV2(input, { action: "submit", i: 0, proof });
        if (result) return result;
      }
      if (!input.files?.length || !input.note)
        throw new TaskInputError("Delivery files and note are required.");
      const files = (await Promise.all(input.files.map(readTaskFile))).map(
        ({ fileName: name, bytes, contentType }) => ({ name, bytes, contentType }),
      );
      const outcome = await deliverTaskOperation(ctx, {
        id: input.id,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        files,
        note: input.note,
      });
      const wait = input.wait
        ? await waitAfterChain(ctx, input.id, outcome.result.milestone.id, "delivered")
        : null;
      return taskResult({ ...outcome, wait });
    },
    async release(input: Input<typeof tasksReleaseTool>) {
      const ctx = await acting(input.wallet);
      if (await taskUsesV2(ctx, input.id, "release")) {
        const view = await taskRequest("release", "getOrder", () => ctx.client.getOrder(input.id), {
          ...ctx,
          codedRefusalsOnly: true,
        });
        if (view.workOrder.terms?.milestones?.length !== 1)
          throw new TaskInputError("Use tasks.milestone for multiple milestones.");
        const result = await maybeV2(input, {
          action: input.finalize ? "finalize" : "approve",
          i: 0,
        });
        if (result) return result;
      }
      const outcome = await releaseTaskOperation(ctx, {
        id: input.id,
        ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
      });
      const wait = input.wait
        ? await waitAfterChain(ctx, input.id, outcome.result.milestone.id, "released")
        : null;
      const indexed =
        wait?.reached && wait.milestone?.state === "released" ? wait.milestone : undefined;
      const share = indexed?.share ?? outcome.result.milestone.share;
      const shareVariants = indexed?.shareVariants ?? outcome.result.milestone.shareVariants;
      return taskResult({
        ...outcome,
        wait,
        ...(share ? { share } : {}),
        ...(shareVariants ? { shareVariants } : {}),
      });
    },
    async share(input: Input<typeof tasksShareTool>) {
      return taskResult(await shareTask(await acting(input.wallet), input));
    },
    async refund(input: Input<typeof tasksRefundTool>) {
      const prepared = await maybeV2(input, { action: "refund" });
      if (prepared) return prepared;
      return taskResult(
        await refundTaskOperation(await acting(input.wallet), {
          id: input.id,
          ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        }),
      );
    },
    async dispute(input: Input<typeof tasksDisputeTool>) {
      if (input.i !== undefined)
        return v2(
          input,
          taskV2ActionSchema.parse({
            action:
              input.action === "split"
                ? "split"
                : input.action === "resolve-unmatched"
                  ? "resolve-unmatched"
                  : "raise-dispute",
            i: input.i,
            ...(input.action === "split"
              ? { toWorker: input.toWorker }
              : input.action === "resolve-unmatched"
                ? {}
                : { evidence: input.evidence }),
          }),
        );
      if (!input.evidenceHash)
        throw new TaskInputError("V1 evidenceHash or V2 i and evidence is required.");
      return feeAction("dispute", input);
    },
    async counterEvidence(input: Input<typeof tasksCounterEvidenceTool>) {
      if (input.i !== undefined)
        return v2(
          input,
          taskV2ActionSchema.parse({
            action: "counter-evidence",
            i: input.i,
            evidence: input.evidence,
          }),
        );
      if (!input.evidenceHash)
        throw new TaskInputError("V1 evidenceHash or V2 i and evidence is required.");
      return feeAction("counter-evidence", input);
    },
    async resolveUnmatched(input: Input<typeof tasksResolveUnmatchedTool>) {
      if (input.i !== undefined) return v2(input, { action: "resolve-unmatched", i: input.i });
      return taskResult(
        await resolveUnmatchedTaskOperation(await acting(input.wallet), {
          id: input.id,
          ...(input.counterparty === undefined ? {} : { counterparty: input.counterparty }),
        }),
      );
    },
    async closeRejected(input: Input<typeof tasksCloseRejectedTool>) {
      return v2(input, { action: "close-rejected", i: input.i });
    },
    async bumpConsentNonce(input: Input<typeof tasksBumpConsentNonceTool>) {
      return v2(
        input,
        taskV2ActionSchema.parse({ action: "bump-consent-nonce", newNonce: input.newNonce }),
      );
    },
    async pruneReviewer(input: Input<typeof tasksPruneReviewerTool>) {
      return v2(
        input,
        taskV2ActionSchema.parse({ action: "prune-reviewer", reviewer: input.reviewer }),
      );
    },
    async pruneReviewers(input: Input<typeof tasksPruneReviewersTool>) {
      return v2(
        input,
        taskV2ActionSchema.parse({ action: "prune-reviewers", reviewers: input.reviewers }),
      );
    },
    async jury(input: Input<typeof tasksJuryTool>) {
      const { ctx, base } = await v2Base(input);
      const result = await runTaskV2Jury(ctx, { ...base, i: input.i, step: input.step });
      return taskResult(result, !result.ok);
    },
    async vote(input: Input<typeof tasksVoteTool>) {
      const { ctx, base } = await v2Base(input);
      const result = await runTaskV2Vote(ctx, {
        ...base,
        i: input.i,
        action: input.action,
        ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
        ...(input.toWorker === undefined ? {} : { toWorker: input.toWorker }),
      });
      return taskResult(result, !result.ok);
    },
    async approveBond(input: Input<typeof tasksApproveBondTool>) {
      return v2(input, { action: "approve-bond" });
    },
    async claimOwed(input: Input<typeof tasksClaimOwedTool>) {
      return v2(
        input,
        taskV2ActionSchema.parse({
          action: "claim-owed",
          ...(input.to === undefined ? {} : { to: input.to }),
        }),
      );
    },
    async reviewerStatus(input: Input<typeof tasksReviewerStatusTool>) {
      const ctx = await context(input.wallet, input.address !== undefined);
      const wallet =
        input.address ??
        (ctx.selected
          ? (await options.session.addressesFor(ctx.selected.name)).address
          : undefined);
      if (!wallet) throw new TaskInputError("address or a local account is required.");
      const deployment = await taskRequest(
        "reviewer-status",
        "deployment",
        () => ctx.client.deployment(),
        ctx,
      );
      return taskResult(
        await readTaskV2ReviewerStatus({
          chainId: deployment.chainId,
          wallet,
          rpcFor:
            options.rpcFor ??
            createTasksRpcFor(await loadConfig(getVapiPaths(home).config), {
              fetch: options.fetchImpl,
            }),
        }),
      );
    },
    async message(input: Input<typeof tasksMessageTool>) {
      return taskResult(
        await messageTask(await acting(input.wallet), { id: input.id, body: input.text }),
      );
    },
    async thread(input: Input<typeof tasksThreadTool>) {
      return taskResult(
        await threadTask(await acting(input.wallet), {
          id: input.id,
          ...(input.after === undefined ? {} : { cursor: input.after }),
        }),
      );
    },
    async questions(input: Input<typeof tasksQuestionsTool>) {
      return taskResult(await questionsTask(await context(undefined, true), input.id));
    },
    async ask(input: Input<typeof tasksAskTool>) {
      return taskResult(
        await askTask(await acting(input.wallet), input.id, {
          body: input.text,
          ...(input.questionId === undefined ? {} : { questionId: input.questionId }),
        }),
      );
    },
    async answer(input: Input<typeof tasksAnswerTool>) {
      return taskResult(
        await answerTask(await acting(input.wallet), input.id, input.questionId, {
          body: input.text,
        }),
      );
    },
    async reply(input: Input<typeof tasksReplyTool>) {
      return taskResult(
        await replyTask(await acting(input.wallet), input.id, input.questionId, {
          body: input.text,
          ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
        }),
      );
    },
    async watch(input: Input<typeof tasksWatchTool>) {
      if (input.waitSeconds === 0) {
        options.session.resolve(input.wallet);
        return taskResult({ events: [], nextCursor: input.after, timedOut: true });
      }
      const controller = new AbortController();
      const deadline = now().getTime() + input.waitSeconds * 1000;
      const progress = { cursor: input.after };
      const timedOut = () => ({ events: [], nextCursor: progress.cursor, timedOut: true });
      const alarm = sleep(input.waitSeconds * 1000, controller.signal).then(
        () => {
          controller.abort();
          return timedOut();
        },
        (error: unknown) => {
          if (!controller.signal.aborted) throw error;
          return timedOut();
        },
      );
      const polling = async () => {
        const ctx = await acting(input.wallet, controller.signal);
        return await watchEvents(ctx, input, now, sleep, deadline, controller.signal, progress);
      };
      try {
        return taskResult(await Promise.race([alarm, polling()]));
      } finally {
        // Cancel the default deadline timer and any pending transport after an early result.
        controller.abort();
      }
    },
    async status(input: Input<typeof tasksStatusTool>) {
      if (input.operationId) {
        if (!input.step) throw new TaskInputError("A V2 step is required with operationId.");
        return taskResult(
          await recoverTaskV2(
            { ...(await acting(input.wallet)), ...(options.sleep ? { sleep: options.sleep } : {}) },
            {
              id: input.id,
              operationId: input.operationId,
              step: input.step,
              abandon: input.abandon,
            },
          ),
        );
      }
      const ctx = await readContext("status", input.wallet);
      return taskResult(await taskStatus(ctx, { id: input.id, signedIn: Boolean(ctx.token) }));
    },
  };
}

async function watchEvents(
  ctx: TaskOperationContext,
  input: Input<typeof tasksWatchTool>,
  now: () => Date,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  deadline: number,
  signal: AbortSignal,
  progress: { cursor: number },
) {
  for (;;) {
    signal.throwIfAborted();
    const page = await taskRequest(
      "watch",
      "events",
      () => ctx.client.events(input.id, { after: progress.cursor, wait: 0 }, { signal }),
      ctx,
    );
    signal.throwIfAborted();
    // Do not advance past events that arrived outside the caller's window.
    if (now().getTime() >= deadline)
      return { events: [], nextCursor: progress.cursor, timedOut: true };
    const next = nextTaskEvents(page, progress.cursor);
    progress.cursor = next.nextCursor;
    const reached =
      input.until !== undefined &&
      next.events.some((event) => taskStateMatches(input.until!, taskEventState(event)));
    if (next.events.length || reached)
      return { ...next, ...(reached ? { reached: input.until } : {}), timedOut: false };
    const remaining = deadline - now().getTime();
    if (remaining <= 0) return { ...next, timedOut: true };
    await sleep(Math.min(TASK_LIMITS.watchIntervalMinMs, remaining), signal);
    if (now().getTime() >= deadline)
      return { events: [], nextCursor: progress.cursor, timedOut: true };
  }
}

function abortableFetch(fetchImpl: typeof fetch, signal: AbortSignal): typeof fetch {
  return async (input, init) => {
    signal.throwIfAborted();
    const original = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const response = await fetchImpl(input, {
      ...init,
      signal: original ? AbortSignal.any([original, signal]) : signal,
    });
    signal.throwIfAborted();
    return response;
  };
}

function taskResult(value: object, isError = false, verbatimFields?: object) {
  const result = { ...normalizeTaskV2Outcomes(value), ...verbatimFields };
  return {
    ...(isError ? { isError: true as const } : {}),
    structuredContent: result,
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
  };
}
