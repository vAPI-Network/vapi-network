import { readFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { agentAccessToken, AgentLinkError } from "../account/agent-link.js";
import {
  agentProfileSchema,
  listAgentProfiles,
  type AgentProfileParser,
} from "../wallet/agent-profiles.js";
import {
  DEFAULT_AUTO_RELEASE_BELOW_USD,
  DEFAULT_MAX_PER_TASK_USD,
  walletTaskPolicySchema,
  type WalletTaskPolicy,
} from "../config.js";
import type { SecretStore } from "../wallet/secret-store.js";
import { SpendCapError } from "../pay/spend-policy.js";
import type { WalletName } from "../wallet/wallet-name.js";
import type { WalletStore } from "../wallet/wallet-store.js";
import { TasksChainError, TasksChainUnavailableError, type TasksChain } from "./chain-port.js";
import { taskV2OutcomeLines } from "./v2-events.js";
import {
  isCodedTasksRefusal,
  parseTasksRefusal,
  TasksClientError,
  tasksHttpError,
  type TasksClient,
} from "./client.js";
import type { PendingTransactions } from "./pending-transactions.js";
import { parseFeeBp, taskMoney, type TaskMoney } from "./money.js";
import { safeTaskRetryAfter } from "./retry-after.js";
import { terminalSafeMessage } from "./terminal-text.js";
import { TaskInputError, TaskOperationError } from "./task-errors.js";
import {
  boardQuerySchema,
  type EventsResponse,
  type GetOrderResponse,
  type PoolClaimProof,
  type PoolClaimSigningPayload,
  type ProposeInput,
  type UploadFileInput,
} from "./types.js";

export { TaskInputError, TaskOperationError };

export class TaskDurationConflictError extends TaskInputError {
  readonly taskDuration: string;
  constructor(taskDurationSeconds: number) {
    const taskDuration = durationText(taskDurationSeconds);
    super(
      `durationSeconds is only accepted when the task has no duration; this task's duration is ${taskDuration}.`,
    );
    this.name = "TaskDurationConflictError";
    this.taskDuration = taskDuration;
  }
}

function durationText(seconds: number): string {
  for (const [unit, size] of [
    ["d", 86400],
    ["h", 3600],
    ["m", 60],
  ] as const)
    if (seconds % size === 0) return `${seconds / size}${unit}`;
  return `${seconds}s`;
}

export type TaskRoute = keyof TasksClient;
export const PENDING_SERVER_ROUTES: ReadonlySet<TaskRoute> = new Set([
  "board",
  "publicTask",
  "receipt",
  "events",
  "submit",
  "feed",
  "show",
  "post",
  "checkin",
  "pending",
]);

export function isMissingTaskEntity(code: unknown, message: unknown): boolean {
  return (
    (typeof code === "string" && /^(?:task|work_order|receipt|order)_not_found$/iu.test(code)) ||
    (typeof message === "string" &&
      /\b(?:task|work order|order|receipt)\b.*\bnot found\b/iu.test(message))
  );
}

export function publicNotFoundFetch(fetchImpl: typeof fetch, baseUrl: string): typeof fetch {
  const base = baseUrl.replace(/\/+$/u, "");
  return async (input, init) => {
    // One set of headers for the call, as fetch builds it: headers passed with the call replace
    // the request's own. The bearer is read before and after the call, because a caller may
    // clear its own headers meanwhile and a fetch implementation may refresh the bearer in place.
    const headers =
      init?.headers === undefined
        ? input instanceof Request
          ? input.headers
          : undefined
        : new Headers(init.headers);
    const bearer = () => headers?.get("Authorization")?.slice("Bearer ".length);
    const sentWith = bearer();
    const response = await fetchImpl(
      input,
      init?.headers === undefined ? init : { ...init, headers },
    );
    const url = input instanceof Request ? input.url : String(input);
    if (
      response.status !== 404 ||
      !url.startsWith(base) ||
      !/^\/api\/(?:tasks|receipts)\/[^/?#]+(?:[?#].*)?$/u.test(url.slice(base.length))
    )
      return response;
    const raw = await response
      .clone()
      .text()
      .catch(() => "");
    const refusal = parseTasksRefusal(raw);
    if (isMissingTaskEntity(refusal.code, refusal.message)) return response;
    await response.body?.cancel();
    // The shared refusal handler decides whether the code may be shown, for either bearer.
    const codes = [sentWith, bearer()].map(
      (bearerToken) =>
        tasksHttpError(404, refusal, undefined, undefined, { bearerToken }).serverCode,
    );
    const serverCode = codes.every((code) => code !== undefined) ? codes[0] : undefined;
    throw new TasksClientError("http", "The public task route is unavailable.", 404, serverCode);
  };
}

export function taskSignInRefusal(
  verb: string,
  error: Pick<TasksClientError, "status" | "serverCode">,
  signInHint: string,
  publicRoute = false,
): TaskOperationError | undefined {
  if (error.status === 403 && error.serverCode === "insufficient_scope")
    return new TaskOperationError(
      "insufficient_scope",
      signInHint.includes("auth.link")
        ? "This sign-in lacks Tasks access. Call auth.link again."
        : "This sign-in lacks Tasks access. Run vapi login again.",
    );
  if (!publicRoute && (error.status === 401 || (error.status === 403 && !error.serverCode)))
    return new TaskOperationError("not_signed_in", `${verb} needs sign-in. ${signInHint}`);
}

function taskRetryDetails(retryAfter: unknown, details?: Record<string, unknown>) {
  const hint = safeTaskRetryAfter(retryAfter);
  return hint === undefined ? details : { ...details, retryAfter: hint };
}

export function taskV2Refusal(error: TasksClientError, details?: Record<string, unknown>) {
  return new TaskOperationError(
    error.serverCode ?? error.code,
    error.message,
    undefined,
    isCodedTasksRefusal(error) ? taskRetryDetails(error.retryAfter, details) : details,
  );
}

export async function taskRequest<T>(
  verb: string,
  route: TaskRoute,
  operation: () => Promise<T>,
  options: { signInHint: string; claimsCloseAt?: string; codedRefusalsOnly?: boolean },
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (options.codedRefusalsOnly && !isCodedTasksRefusal(error)) throw error;
    if (
      error instanceof TasksChainUnavailableError ||
      (error instanceof Error && "code" in error && error.code === "chain_unavailable")
    ) {
      const hash =
        typeof error === "object" &&
        error !== null &&
        "manifestHash" in error &&
        typeof error.manifestHash === "string"
          ? (error.manifestHash as `0x${string}`)
          : undefined;
      throw new TaskOperationError(
        "chain_unavailable",
        "An acting wallet is required for task chain operations.",
        hash,
        error instanceof TaskOperationError ? error.details : undefined,
      );
    }
    const refusal =
      error instanceof TasksClientError
        ? error
        : error instanceof TasksChainError && isCodedTasksRefusal(error.refusal)
          ? error.refusal
          : undefined;
    if (refusal) {
      if (refusal.code === "invalid_input") throw new TaskInputError(refusal.message);
      if (refusal.status === 409 && refusal.serverCode === "pool_claims_closed") {
        const cutoff = options.claimsCloseAt;
        throw new TaskOperationError(
          "pool_claims_closed",
          cutoff
            ? `Claims for this pool closed at ${cutoff}. Nothing was submitted.`
            : "Claims for this pool have closed. Nothing was submitted.",
        );
      }
      if (
        route === "poolClaimMedia" &&
        refusal.status === 404 &&
        !["task_not_found", "pool_claim_not_found", "pool_claim_media_not_found"].includes(
          refusal.serverCode ?? "",
        )
      )
        throw new TaskOperationError(
          "pool_claim_media_unsupported",
          "This server does not offer per-file links yet.",
        );
      const signIn = taskSignInRefusal(
        verb,
        refusal,
        options.signInHint,
        ["board", "publicTask", "receipt", "feed", "deployment", "questions"].includes(route),
      );
      const chainOutcome =
        error instanceof TasksChainError
          ? {
              broadcast: error.broadcast,
              authorizationExposed: error.authorizationExposed,
              ...(error.transactionHash ? { transactionHash: error.transactionHash } : {}),
            }
          : undefined;
      if (signIn) {
        if (!chainOutcome) throw signIn;
        throw new TaskOperationError(signIn.code, signIn.message, undefined, chainOutcome);
      }
      if (
        refusal.status === 404 &&
        PENDING_SERVER_ROUTES.has(route) &&
        !isMissingTaskEntity(refusal.serverCode, refusal.message)
      )
        throw new TaskOperationError(
          "not_available",
          `${verb} is not available on this server yet.`,
        );
      throw new TaskOperationError(
        refusal.serverCode ?? (refusal.status ? `http_${refusal.status}` : refusal.code),
        // A client supplied by the caller raises its own errors; the HTTP ones are already safe.
        terminalSafeMessage(refusal.message),
        undefined,
        taskRetryDetails(refusal.retryAfter, chainOutcome),
      );
    }
    throw error;
  }
}

export async function resolveTaskBearer(args: {
  secrets: SecretStore;
  wallets: WalletStore;
  wallet: WalletName;
  baseUrl: string;
  signInHint: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<string | undefined> {
  const link = args.wallets.entry(args.wallet)?.link;
  if (!link) return undefined;
  if (new URL(link.apiBase).origin !== new URL(args.baseUrl).origin)
    throw new TaskOperationError(
      "not_signed_in",
      `The acting wallet is linked to a different server. ${args.signInHint}`,
    );
  try {
    const token = await agentAccessToken({
      secrets: args.secrets,
      wallets: args.wallets,
      wallet: args.wallet,
      ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
      ...(args.now ? { now: args.now } : {}),
    });
    const current = args.wallets.entry(args.wallet)?.link;
    if (current?.clientId !== link.clientId || current.apiBase !== link.apiBase)
      throw new TaskOperationError(
        "not_signed_in",
        "The acting wallet's sign-in changed. Retry with its current server.",
      );
    return token;
  } catch (error) {
    if (error instanceof AgentLinkError && error.code === "not_linked") return undefined;
    throw error;
  }
}

export const TASK_LIMITS = {
  postDeadlineMinMs: 600000,
  proposalDurationMinMs: 600000,
  proposalDurationMaxMs: 7776000000,
  proposalDurationUnitMs: 1000,
  proposalNoteMin: 1,
  proposalNoteMax: 8000,
  titleMin: 3,
  titleMax: 120,
  briefMin: 10,
  briefMax: 8000,
  maxAwardsMin: 1,
  maxAwardsMax: 50,
  deliveryFilesMin: 1,
  deliveryFilesMax: 20,
  deliveryNoteMax: 32000,
  messageMin: 1,
  messageMax: 10000,
  searchTypes: boardQuerySchema.shape.type.unwrap().options,
  searchTabs: ["trending", "new", "closing", "paid"],
  disputeEvidenceHash: /^0x[0-9a-fA-F]{64}$/u,
  uploadBytesMin: 1,
  uploadBytesMax: 50 * 1024 * 1024,
  watchIntervalMinMs: 1000,
} as const;

/**
 * The whole seconds a proposal or submission duration signs, or undefined when
 * the duration is not whole seconds from 10 minutes to 90 days.
 */
export function proposalDurationSeconds(durationMs: number): number | undefined {
  const seconds = durationMs / TASK_LIMITS.proposalDurationUnitMs;
  return Number.isInteger(seconds) &&
    durationMs >= TASK_LIMITS.proposalDurationMinMs &&
    durationMs <= TASK_LIMITS.proposalDurationMaxMs
    ? seconds
    : undefined;
}

export function parseTaskDuration(text: string, now: Date): number {
  const match = /^(\d+)(s|m|h|d)$/u.exec(text);
  const units: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  let milliseconds: number;
  if (match) milliseconds = Number(match[1]) * units[match[2]!]!;
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(text)) {
    const datePart = text.slice(0, 10),
      day = new Date(`${datePart}T00:00:00Z`);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== datePart)
      throw new TaskInputError("Expected a valid ISO-8601 timestamp.");
    milliseconds = Date.parse(text) - now.getTime();
  } else
    throw new TaskInputError(
      "Expected a duration such as 10m, 48h or 7d, or an ISO-8601 timestamp.",
    );
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds <= 0 ||
    !Number.isFinite(now.getTime()) ||
    !Number.isFinite(new Date(now.getTime() + milliseconds).getTime())
  )
    throw new TaskInputError(
      "The duration or timestamp must be in the future and within the supported date range.",
    );
  return milliseconds;
}

export async function readTaskFile(path: string): Promise<UploadFileInput> {
  let details;
  try {
    details = await stat(path);
  } catch {
    throw new TaskInputError(`Task file ${JSON.stringify(path)} could not be read.`);
  }
  if (!details.isFile())
    throw new TaskInputError(
      `Task file ${JSON.stringify(path)} must be a regular file, not a directory.`,
    );
  const types: Record<string, UploadFileInput["contentType"]> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".csv": "text/csv",
  };
  const contentType = types[extname(path).toLowerCase()];
  if (!contentType)
    throw new TaskInputError("Task files must be images, PDF, ZIP, text, Markdown, JSON or CSV.");
  const bytes = await readFile(path);
  if (bytes.length < TASK_LIMITS.uploadBytesMin || bytes.length > TASK_LIMITS.uploadBytesMax)
    throw new TaskInputError("Task files must contain between 1 byte and 50 MiB.");
  return {
    fileName: basename(path),
    bytes: Uint8Array.from(bytes),
    contentType,
    purpose: "delivery",
  };
}

export function validTaskBrief(title: string, description: string): boolean {
  return (
    title.trim().length >= TASK_LIMITS.titleMin &&
    title.trim().length <= TASK_LIMITS.titleMax &&
    description.trim().length >= TASK_LIMITS.briefMin &&
    description.trim().length <= TASK_LIMITS.briefMax
  );
}
export type ProposalTerms = {
  title: string;
  description: string;
  amount: bigint;
  durationSeconds: number;
};
type ConfiguredDeployment = Extract<
  Awaited<ReturnType<TasksClient["deployment"]>>,
  { configured: true }
>;
export function proposalTerms(
  id: string,
  address: `0x${string}`,
  deployment: ConfiguredDeployment,
  terms: ProposalTerms,
): ProposeInput["signedPayload"] {
  return {
    version: "work-proposal-v1",
    workOrderId: id,
    // The server lowercases addresses before canonicalizing the signed payload.
    providerAddress: address.toLowerCase() as `0x${string}`,
    pricingModel: "fixed",
    milestones: [
      {
        version: "work-milestone-terms-v1",
        title: terms.title,
        description: terms.description,
        acceptanceCriteria: ["Complete the task described in these terms."],
        workDurationSeconds: terms.durationSeconds,
        acceptanceWindowSeconds: 604800,
        budget: {
          network: deployment.network as `eip155:${number}`,
          asset: `${deployment.network}/erc20:${deployment.usdc}`,
          amountBaseUnits: terms.amount.toString(),
        },
        escrow: { protocol: "escrow-v1", contract: deployment.escrowContract },
        evidenceRules: { acceptedInputs: ["text", "private-file"], exactCommitRequired: false },
      },
    ],
  };
}
export type PoolClaimTerms = {
  title: string;
  description: string;
  /** The pool's reward per claim in USDC base units; vAPI refuses any other amount. */
  rewardBaseUnits: string;
  proof: PoolClaimProof;
  inviteCode?: string;
};
/**
 * The work-proposal-v1 payload of a pool claim, shaped as vAPI's own claim form builds it
 * (vapi-app client/v2/simple/pool-claim.tsx). The invite code is part of the signed payload.
 */
export function poolClaimTerms(
  id: string,
  address: `0x${string}`,
  deployment: ConfiguredDeployment,
  terms: PoolClaimTerms,
): PoolClaimSigningPayload {
  return {
    version: "work-proposal-v1",
    workOrderId: id,
    providerAddress: address.toLowerCase() as `0x${string}`,
    pricingModel: "fixed",
    kind: "claim",
    proof: terms.proof,
    ...(terms.inviteCode === undefined ? {} : { inviteCode: terms.inviteCode }),
    milestones: [
      {
        version: "work-milestone-terms-v1",
        title: terms.title,
        description: terms.description,
        acceptanceCriteria: ["Proof matches the posted pool brief"],
        acceptanceWindowSeconds: 604800,
        budget: {
          network: deployment.network as `eip155:${number}`,
          asset: `${deployment.network}/erc20:${deployment.usdc}`,
          amountBaseUnits: terms.rewardBaseUnits,
        },
        escrow: { protocol: "escrow-v1", contract: deployment.escrowContract },
        evidenceRules: { acceptedInputs: ["text", "private-file"], exactCommitRequired: false },
      },
    ],
  };
}
export function orderReceipts(
  order: GetOrderResponse["workOrder"],
  baseUrl: string,
): { receiptUrl: string; receiptUrlSource: "escrow" }[] {
  if (order.version !== "work-order-view-v1") return [];
  return order.milestones
    .filter(
      (m) =>
        ["released", "refunded"].includes(m.state) ||
        (m.escrowState === "resolved" && m.resolution !== null),
    )
    .map((m) => ({
      receiptUrl: `${baseUrl.replace(/\/+$/u, "")}/receipts/${m.escrowContract}`,
      receiptUrlSource: "escrow",
    }));
}

export const TASK_WATCH_STATES = [
  "open",
  "awarded",
  "funded",
  "delivered",
  "paid",
  "released",
  "refunded",
  "disputed",
  "expired",
  "closed",
  "completed",
  "cancelled",
  "checkin",
  "stalled",
  "claimed",
  "judging",
  "milestone",
] as const;
export function taskEventState(event: { type: string; payload: Record<string, unknown> }): string {
  return typeof event.payload.state === "string"
    ? event.payload.state.toLowerCase()
    : (event.type.split(".").at(-1)?.toLowerCase() ?? event.type.toLowerCase());
}
export function taskStateMatches(until: string, state: string): boolean {
  return until === state || (until === "paid" && state === "released");
}
export function nextTaskEvents(
  page: EventsResponse,
  cursor: number,
): { events: EventsResponse["events"]; nextCursor: number } {
  if (!Number.isSafeInteger(page.nextAfter) || page.nextAfter < cursor)
    throw new TaskOperationError(
      "invalid_response",
      "The task event cursor regressed or is malformed.",
    );
  for (const event of page.events)
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 0)
      throw new TaskOperationError("invalid_response", "A task event sequence is malformed.");
  const seen = new Set<number>();
  const events = [...page.events]
    .sort((a, b) => a.sequence - b.sequence)
    .filter((event) => {
      if (event.sequence <= cursor || seen.has(event.sequence)) return false;
      seen.add(event.sequence);
      return true;
    });
  return {
    events,
    nextCursor: Math.max(cursor, page.nextAfter, ...page.events.map((e) => e.sequence)),
  };
}

export type TaskPolicy = {
  maxPerTaskUsd: number;
  approveAboveUsd: number;
  autoReleaseBelowUsd: number;
  /**
   * Where the limits come from: the wallet's agent profile, the limits its owner set with
   * `vapi accounts caps` (an account without a profile), or the built-in defaults.
   */
  source: "agent-profile" | "account" | "defaults";
};
/**
 * The task limits on a wallet's own entry in `wallets.json`. Read without the wallet store so
 * the Tasks entry point stays free of key handling. Anything unreadable keeps the defaults.
 */
async function accountTaskPolicy(
  directory: string,
  wallet: string,
  warn?: (message: string) => void,
): Promise<WalletTaskPolicy | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(directory, "wallets.json"), "utf8");
  } catch {
    return undefined;
  }
  try {
    const wallets = (JSON.parse(raw) as { wallets?: Record<string, { taskPolicy?: unknown }> })
      .wallets;
    const stored =
      wallets && Object.hasOwn(wallets, wallet) ? wallets[wallet]?.taskPolicy : undefined;
    return stored === undefined ? undefined : walletTaskPolicySchema.parse(stored);
  } catch {
    warn?.(`The task limits stored for account ${wallet} are unreadable; using the defaults.`);
    return undefined;
  }
}
export async function taskPolicyForWallet(args: {
  directory: string;
  wallet: string;
  schema: AgentProfileParser;
  warn?: (message: string) => void;
}): Promise<TaskPolicy> {
  let invalid = false;
  const profiles = await listAgentProfiles(args.directory, {
    schema: args.schema,
    ...(args.warn ? { warn: args.warn } : {}),
    onInvalid: () => {
      invalid = true;
    },
  });
  if (invalid) throw new TaskInputError("An invalid agent profile prevents task policy selection.");
  const matches = profiles.filter((profile) => profile.wallet === args.wallet);
  if (matches.length > 1)
    throw new TaskInputError(
      `More than one agent profile uses wallet ${args.wallet}; task policy is ambiguous.`,
    );
  const profile = matches[0];
  if (profile)
    return {
      maxPerTaskUsd: profile.maxPerTaskUsd,
      approveAboveUsd: profile.approveAboveUsd,
      autoReleaseBelowUsd: profile.autoReleaseBelowUsd,
      source: "agent-profile",
    };
  const account = await accountTaskPolicy(args.directory, args.wallet, args.warn);
  const stored = account?.maxPerTaskUsd !== undefined || account?.approveAboveUsd !== undefined;
  return {
    maxPerTaskUsd: account?.maxPerTaskUsd ?? DEFAULT_MAX_PER_TASK_USD,
    approveAboveUsd:
      account?.approveAboveUsd ?? agentProfileSchema.shape.approveAboveUsd.parse(undefined),
    autoReleaseBelowUsd: DEFAULT_AUTO_RELEASE_BELOW_USD,
    source: stored ? "account" : "defaults",
  };
}

export type MoneySnapshot = {
  order: GetOrderResponse;
  escrowId: string;
  money: TaskMoney;
  readiness:
    | { ok: true; value: Awaited<ReturnType<TasksClient["deployment"]>> }
    | { ok: false; error: unknown };
};
export async function taskMoneySnapshot(
  client: TasksClient,
  orderId: string,
  escrowId?: string,
  options: { signInHint: string } = { signInHint: "" },
): Promise<MoneySnapshot> {
  const order = await taskRequest(
      "task money",
      "getOrder",
      () => client.getOrder(orderId),
      options,
    ),
    workOrder = order.workOrder;
  if (workOrder.id !== orderId || workOrder.version !== "work-order-view-v1")
    throw new TaskOperationError(
      "invalid_response",
      "A private task order matching the requested ID is required.",
    );
  const matches = escrowId
    ? workOrder.milestones.filter((m) => m.id === escrowId)
    : workOrder.milestones;
  if (matches.length !== 1)
    throw new TaskOperationError("invalid_response", "Select one task milestone by escrow ID.");
  const milestone = matches[0]!;
  if (milestone.workOrderId !== orderId)
    throw new TaskOperationError("invalid_response", "The milestone belongs to a different task.");
  let readiness: MoneySnapshot["readiness"];
  try {
    readiness = { ok: true, value: await client.deployment() };
  } catch (error) {
    readiness = { ok: false, error };
  }
  return {
    order,
    escrowId: milestone.id,
    money: taskMoney(milestone.amountBaseUnits, readiness.ok ? parseFeeBp(readiness.value) : null),
    readiness,
  };
}
export function cachedMoneyClient(client: TasksClient, snapshot: MoneySnapshot): TasksClient {
  return new Proxy(client, {
    get(target, property) {
      if (property === "getOrder")
        return async (id: string) => {
          if (id !== snapshot.order.workOrder.id)
            throw new Error("The cached task order does not match the requested ID.");
          return snapshot.order;
        };
      if (property === "deployment")
        return async () => {
          if (snapshot.readiness.ok) return snapshot.readiness.value;
          throw snapshot.readiness.error;
        };
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
export function fundingRefusalReason(
  error: unknown,
): "policy.perTask" | "policy.perDay" | undefined {
  // x402 payments wrap the reservation's SpendCapError in a structured
  // SpendCapExceededError; read the cause first, then the structured cap.
  if (error instanceof Error && error.name === "SpendCapExceededError") {
    const fromCause = fundingRefusalReason(error.cause);
    if (fromCause) return fromCause;
    return "cap" in error && error.cap === "per_day" ? "policy.perDay" : undefined;
  }
  if (!(
    error instanceof SpendCapError ||
    (error instanceof Error && error.name === "SpendCapError")
  ))
    return undefined;
  const code = "code" in error ? error.code : undefined;
  return code === "per_task_cap_exceeded"
    ? "policy.perTask"
    : code === "per_day_cap_exceeded"
      ? "policy.perDay"
      : undefined;
}

export type TaskOperationContext = {
  /**
   * Reads the live Tasks V2 fee and size limit from the pinned factory (`readTaskV2Limits`).
   * Optional: without it, or when it returns undefined, the hosted fee is shown and the API
   * and the contract enforce the limit.
   */
  limitsV2?: import("./v2-limits.js").TaskV2LimitsReader;
  pending?: PendingTransactions;
  client: TasksClient;
  chain: TasksChain;
  baseUrl: string;
  randomUUID: () => string;
  signInHint: string;
};
export type TaskUnlock = () => Promise<{
  address: `0x${string}`;
  signMessage(message: string): Promise<`0x${string}`>;
}>;

const questionEventLabels = new Map([
  ["task.question", "question asked"],
  ["task.answer", "poster answered a question"],
  ["task.reply", "question reply posted"],
]);
/** Human alert copy; event JSON stays byte-for-value intact. */
export function taskEventLine(event: {
  sequence: number;
  type: string;
  payload: Record<string, unknown>;
}): string {
  const label =
    event.type === "task.judging"
      ? `deadline passed, ${event.payload.submissionCount} submissions, pick winners`
      : event.type === "task.claimed"
        ? "first submission received"
        : event.type === "task.checkin"
          ? `check-in: ${event.payload.status ?? "received"}`
          : event.type === "task.stalled"
            ? "task stalled"
            : event.type === "task.milestone"
              ? "milestone updated"
              : event.type === "task.released"
                ? "escrow released"
                : (questionEventLabels.get(event.type) ?? event.type);
  return `${event.sequence}: ${[label, ...taskV2OutcomeLines(event.payload)].join(" · ")}`;
}

export function requireTaskMethod<K extends keyof TasksClient>(
  client: TasksClient,
  name: K,
): NonNullable<TasksClient[K]> {
  const method = client[name];
  if (typeof method !== "function")
    throw new TaskOperationError(
      "not_supported",
      `Task method ${name} is not supported by this SDK adapter.`,
    );
  return method.bind(client) as NonNullable<TasksClient[K]>;
}
