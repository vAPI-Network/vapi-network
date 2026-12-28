import { z } from "zod";
import {
  hireInputSchema,
  hiredOrderSchema,
  ownerDraft,
  type HireInput,
  type HireResult,
  type SavedDraft,
} from "./hire.js";

import {
  checkPostedPool,
  poolPostForWire,
  checkinInputSchema,
  checkinResponseSchema,
  pendingActionsResponseSchema,
  type CheckinInput,
} from "./v2.js";
import { safeTaskRetryAfter } from "./retry-after.js";
import { ECHOED_VOTE, terminalSafeMessage } from "./terminal-text.js";
import { createPublicFetch } from "../pay/net-guard.js";
import {
  answerTaskInputSchema,
  askTaskInputSchema,
  boardQuerySchema,
  configureWebhookInputSchema,
  eventsQuerySchema,
  feedQuerySchema,
  operationMutationInputSchema,
  operationStepInputSchema,
  poolAllowlistBody,
  createPoolInvitesInputSchema,
  proposeInputSchema,
  replyTaskInputSchema,
  submitInputSchema,
  tasksResponseSchemas,
  taskShareSettingSchema,
} from "./types.js";
import type {
  AcceptProposalInput,
  AnswerTaskInput,
  AskTaskInput,
  BoardQuery,
  CounterEvidenceEscrowInput,
  ConfigureWebhookInput,
  CreateOrderInput,
  CreateUploadInput,
  DeliverEscrowInput,
  DisputeEscrowInput,
  EventsQuery,
  FeedQuery,
  FinalizeUploadResponse,
  FundEscrowInput,
  ListMessagesQuery,
  ListOrdersQuery,
  OperationMutationInput,
  OperationStepInput,
  ProposeInput,
  ProposeScopeInput,
  ReplyTaskInput,
  SendMessageInput,
  SignScopeInput,
  TaskSubmissionInput,
  TaskShareSetting,
  SetTaskShareResponse,
  UploadFileInput,
} from "./types.js";

import {
  taskV2ActionSchema,
  taskV2ConsentSchema,
  taskV2ConsentRequestResponseSchema,
  taskV2PreparedSchema,
  taskV2SignatureResponseSchema,
  taskV2OperationResponseSchema,
  taskV2RecoverySchema,
  taskV2AbandonSchema,
  taskV2StepSchema,
  type TaskV2Action,
  type TaskV2Consent,
  type TaskV2Prepared,
} from "./v2-write.js";
import {
  offerCreateInputSchema,
  offerResponseSchema,
  offerUpdateInputSchema,
  providerProfileCreateRequestSchema,
  providerProfileMutationResponseSchema,
  providerProfileResponseSchema,
  providerProfileUpdateInputSchema,
  type OfferCreateInput,
  type OfferResponse,
  type OfferUpdateInput,
  type ProviderProfileCreateRequest,
  type ProviderProfileMutationResponse,
  type ProviderProfileResponse,
  type ProviderProfileUpdateInput,
} from "./provider.js";

const publicFetch = createPublicFetch({ allowPrivateNetwork: false });

export type TasksClientOptions = {
  baseUrl: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export type TasksRequestOptions = { signal?: AbortSignal };

/** Retain the same key when retrying the same mutation. The client never retries automatically. */
export type TasksMutationOptions = TasksRequestOptions & { idempotencyKey: string };

type TaskV2OperationBody = {
  step: string;
  transactionHash?: string;
  proof?: "expired-authorization";
};

const tasksClientErrorBrand = Symbol.for("@vapi-network/core/TasksClientError");

export class TasksClientError extends Error {
  readonly [tasksClientErrorBrand] = true;

  // The CLI and hosted MCP adapter can load separate bundled copies of core.
  static [Symbol.hasInstance](error: unknown): boolean {
    return (
      (this === TasksClientError && error instanceof Error && tasksClientErrorBrand in error) ||
      super[Symbol.hasInstance](error)
    );
  }

  constructor(
    readonly code:
      | "invalid_input"
      | "http"
      | "invalid_response"
      | "network"
      | "timeout"
      | "pool_claim_media_insecure",
    message: string,
    readonly status?: number,
    readonly serverCode?: string,
    /** Validated retry hint. Only hinted HTTP 409 responses are retryable. */
    readonly retryAfter?: string,
    /** For a failed ask, reuse this ID and the same body to replay the request. */
    readonly questionId?: string,
    /** A public read must check for vote material even beyond the displayed text. */
    readonly mayEchoVote?: boolean,
    readonly parentOrderId?: string,
  ) {
    super(message);
    this.name = "TasksClientError";
  }
}

type RequestOptions = TasksRequestOptions & {
  idempotencyKey?: string;
  body?: unknown;
  upload?: { bytes: Uint8Array; contentType: string };
  publicRead?: boolean;
  notFoundAsNull?: boolean;
  timeoutFloorMs?: number;
};

const serverErrorSchema = z.object({
  error: z
    .union([
      z.string(),
      z.object({
        code: z.string().optional().catch(undefined),
        parentOrderId: z.string().optional().catch(undefined),
        message: z.string().optional().catch(undefined),
      }),
    ])
    .optional()
    .catch(undefined),
  code: z.string().optional().catch(undefined),
  parentOrderId: z.string().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
  status: z.number().int().min(400).max(599).optional().catch(undefined),
  retryAfter: z.string().optional().catch(undefined),
});

/** Decode the nested, flat and legacy string forms of a hosted refusal. */
export function parseTasksRefusal(raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { plainText: raw };
  }
  const parsed = serverErrorSchema.safeParse(value);
  const server = parsed.success ? parsed.data : undefined;
  const nested = typeof server?.error === "object" ? server.error : undefined;
  const code = nested?.code ?? server?.code;
  const validCode = code && /^[A-Za-z0-9_.:-]{1,64}$/u.test(code) ? code : undefined;
  return {
    code: validCode,
    invalidCode: code !== validCode,
    nested: nested !== undefined,
    parentOrderId: nested?.parentOrderId ?? server?.parentOrderId,
    message:
      typeof server?.error === "string"
        ? server.error || server.message
        : (nested?.message ?? server?.message),
    status: server?.status,
    retryAfter: server?.retryAfter,
  };
}

/** At most `limit` UTF-16 units, without leaving half of a surrogate pair at the end. */
function wholeCharacters(text: string, limit: number): string {
  const cut = text.slice(0, limit);
  return /[\ud800-\udbff]$/u.test(cut) && text.length > limit ? cut.slice(0, -1) : cut;
}

export function tasksHttpError(
  status: number,
  refusal: ReturnType<typeof parseTasksRefusal>,
  fallback = `HTTP ${status}`,
  retryAfter?: string,
  options: { bearerToken?: string; singleLine?: boolean } = {},
): TasksClientError {
  const bearerToken = options.bearerToken?.trim();
  const echoesToken = (text: string | undefined) =>
    Boolean(bearerToken && text?.includes(bearerToken));
  // A delay or an ID is shown only in its validated form, so an echo is the whole value.
  const isToken = (value: string | undefined) =>
    Boolean(bearerToken && value?.trim().toLowerCase() === bearerToken.toLowerCase());
  const code = echoesToken(refusal.code) ? undefined : refusal.code;
  const auth = status === 401 || (status === 403 && !code);
  const fullMessage = refusal.message || refusal.plainText || "";
  const singleLine = (status === 403 && code) || options.singleLine;
  const body = singleLine
    ? fullMessage
    : refusal.message || refusal.plainText?.replace(/\s+/gu, " ").trim();

  // Check full strings before truncating or escaping. A reason phrase is hosted text too.
  const unsafe = (text: string) => echoesToken(text) || /\bBearer\s+\S+/iu.test(text);
  const safeFallback = unsafe(fallback) ? `HTTP ${status}` : fallback;
  const display =
    auth || unsafe(fullMessage)
      ? (code ?? safeFallback)
      : body || (singleLine && code) || safeFallback;
  const mayEchoVote =
    (!auth && (refusal.invalidCode || ECHOED_VOTE.test(fullMessage))) || ECHOED_VOTE.test(display);

  // The chain also accepts fractional delays. Keep the original valid header for replay.
  const hint = retryAfter?.trim();
  const validHint =
    hint &&
    // Also in the form the delay is shown in: "0120" is displayed as "120".
    !isToken(hint) &&
    !isToken(safeTaskRetryAfter(hint)) &&
    (safeTaskRetryAfter(hint) !== undefined || /^\d+\.\d+$/u.test(hint));
  return new TasksClientError(
    "http",
    wholeCharacters(terminalSafeMessage(wholeCharacters(display, 300)), 300),
    status,
    code,
    validHint ? hint : undefined,
    undefined,
    mayEchoVote || undefined,
    isToken(refusal.parentOrderId) ? undefined : z.uuid().safeParse(refusal.parentOrderId).data,
  );
}

export function isCodedTasksRefusal(
  error: unknown,
): error is TasksClientError & { serverCode: string } {
  return error instanceof TasksClientError && error.status === 403 && Boolean(error.serverCode);
}

type RefusalOptions = {
  signal: AbortSignal;
  callerSignal?: AbortSignal;
  idempotentWrite?: boolean;
  headers: Headers;
  fallback?: string;
};

/** Handle a non-success response identically across Tasks transports. */
export async function readTasksHttpError(
  response: Response,
  options: RefusalOptions,
): Promise<TasksClientError> {
  return (await readTaskFailure(response, options)).error;
}

async function readTaskFailure(response: Response, options: RefusalOptions) {
  const { signal, callerSignal, idempotentWrite, headers } = options;
  let raw: string;
  try {
    signal.throwIfAborted();
    raw = await response.text();
    signal.throwIfAborted();
  } catch (error) {
    // Preserve replay guidance on uncertain writes. A 5xx already carries it.
    if (callerSignal?.aborted || (idempotentWrite && response.status < 500)) throw error;
    raw = "";
  }
  const error = tasksHttpError(
    response.status,
    parseTasksRefusal(raw),
    options.fallback ?? (response.statusText || undefined),
    response.headers.get("Retry-After") ?? undefined,
    { bearerToken: headers.get("Authorization")?.slice("Bearer ".length) },
  );
  return { error, raw };
}

/** HTTP transport for Tasks; OAuth reads use tasks:read and writes use tasks:write.
 * Signing happens outside this client.
 */
export function createTasksClient(options: TasksClientOptions): TasksClientV2 {
  let base: URL;
  try {
    base = new URL(options.baseUrl);
    if (
      !["http:", "https:"].includes(base.protocol) ||
      base.username ||
      base.password ||
      /[?#]/u.test(options.baseUrl)
    ) {
      throw new Error("Invalid base URL");
    }
  } catch {
    throw new TasksClientError(
      "invalid_input",
      "baseUrl must be an HTTP(S) URL without credentials, query, or hash.",
    );
  }
  const baseUrl = base.href.replace(/\/+$/u, "");
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new TasksClientError(
      "invalid_input",
      "timeoutMs must be a positive integer no greater than 2147483647.",
    );
  }
  const fetchImpl = options.fetch ?? publicFetch;

  function readSavedDraft(raw: string) {
    const draft = ownerDraft(raw, base.origin, options.token);
    if (!draft) throw new TasksClientError("invalid_response", "Invalid saved task draft.", 409);
    return draft;
  }

  function writesRoute(id: string) {
    return { path: `/v1/work-orders/${segment(id)}/writes`, capabilities: "award-consent-24h" };
  }

  // Every API call and storage PUT shares transport, timeout, and error handling.
  async function request<T>(
    route: string | ReturnType<typeof writesRoute>,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    schema: z.ZodType<T>,
    call: RequestOptions = {},
    savedDraft?: (raw: string) => T,
  ): Promise<T> {
    let url: URL;
    let headers: Headers;
    let body: BodyInit | undefined;
    try {
      const path = typeof route === "string" ? route : route.path;
      url = new URL(call.upload ? path : `${baseUrl}${path}`);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new TasksClientError(
          "invalid_response",
          "The upload URL must use HTTP(S) without credentials.",
        );
      }
      headers = new Headers({ Accept: "application/json" });
      // Presigned uploads never receive the bearer, even if storage shares the API origin.
      if (
        !call.upload &&
        !call.publicRead &&
        options.token !== undefined &&
        url.origin === base.origin
      ) {
        headers.set("Authorization", `Bearer ${options.token}`);
      }
      if (
        typeof route !== "string" &&
        (method === "POST" || method === "GET") &&
        !call.upload &&
        url.origin === base.origin
      ) {
        headers.set("X-Vapi-Tasks-Capabilities", route.capabilities);
      }
      if (call.idempotencyKey !== undefined) {
        if (!z.uuid().safeParse(call.idempotencyKey).success) {
          throw new TasksClientError("invalid_input", "Idempotency-Key must be a UUID.");
        }
        headers.set("Idempotency-Key", call.idempotencyKey);
      }
      if (call.upload) {
        headers.set("Content-Type", call.upload.contentType);
        headers.set("x-upsert", "false");
        body = Uint8Array.from(call.upload.bytes);
      } else if (call.body !== undefined) {
        headers.set("Content-Type", "application/json");
        body = JSON.stringify(call.body);
      }
    } catch (error) {
      if (error instanceof TasksClientError) throw error;
      throw new TasksClientError("invalid_input", "The request URL, headers, or body are invalid.");
    }

    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new DOMException("Request timed out", "TimeoutError")),
      Math.max(timeoutMs, call.timeoutFloorMs ?? 0),
    );
    const signal = call.signal ? AbortSignal.any([call.signal, timeout.signal]) : timeout.signal;
    try {
      signal.throwIfAborted();
      const response = await fetchImpl(url, { method, headers, body, signal, redirect: "manual" });
      const notFound = call.notFoundAsNull && response.status === 404;
      if (!response.ok && !notFound) {
        const { error, raw } = await readTaskFailure(response, {
          signal,
          callerSignal: call.signal,
          idempotentWrite: call.idempotencyKey !== undefined,
          headers,
        });
        if (savedDraft && error.status === 409 && error.serverCode === "draft_saved")
          return savedDraft(raw);
        throw error;
      }
      signal.throwIfAborted();
      let json: unknown;
      if (notFound) {
        await response.body?.cancel();
        json = null;
      } else if (!call.upload) {
        const raw = await response.text();
        signal.throwIfAborted();
        try {
          json = JSON.parse(raw) as unknown;
        } catch {
          throw new TasksClientError(
            "invalid_response",
            "The task response is not valid JSON at <root>.",
            response.status,
          );
        }
      } else {
        await response.body?.cancel();
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        let issue = parsed.error.issues[0];
        // Show the useful leaf path when a public/private response union fails.
        while (issue?.code === "invalid_union" && issue.errors.length > 0) {
          const branch = issue.errors.reduce((best, errors) =>
            errors.length < best.length ? errors : best,
          );
          issue = branch[0];
        }
        if (issue?.code === "custom" && issue.params?.code === "pool_claim_media_insecure")
          throw new TasksClientError("pool_claim_media_insecure", issue.message);
        const path = issue?.path.join(".") || "<root>";
        throw new TasksClientError(
          "invalid_response",
          `Invalid task response at ${path}: ${issue?.message ?? "Invalid value"}`,
          response.status,
        );
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof TasksClientError) throw error;
      if (timeout.signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
        throw new TasksClientError("timeout", "The task request timed out.");
      }
      // A caller's own fetch can put the request headers in its error text.
      const token = options.token?.trim();
      const message = error instanceof Error ? error.message : "";
      throw new TasksClientError(
        "network",
        message && !(token && message.includes(token)) ? message : "The task request failed.",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  function segment(id: string): string {
    try {
      if (!id || id === "." || id === "..") throw new Error("Invalid path parameter");
      return encodeURIComponent(id);
    } catch {
      throw new TasksClientError("invalid_input", "A valid path parameter is required.");
    }
  }

  function query(values: object): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) params.set(key, String(value));
    }
    return params.size ? `?${params}` : "";
  }

  function input<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new TasksClientError(
        "invalid_input",
        `Invalid task input at ${issue?.path.join(".") || "<root>"}: ${issue?.message ?? "Invalid value"}`,
      );
    }
    return parsed.data;
  }

  const client = {
    prepareV2(id: string, write: TaskV2Action, call: TasksMutationOptions) {
      return request(writesRoute(id), "POST", taskV2PreparedSchema, {
        ...call,
        body: { mode: "prepare", write: input(taskV2ActionSchema, write) },
      });
    },
    signV2(id: string, consent: TaskV2Consent, call: TasksMutationOptions) {
      return request(writesRoute(id), "POST", taskV2PreparedSchema, {
        ...call,
        body: {
          mode: "sign",
          consent: {
            ...input(taskV2ConsentSchema, consent),
            workOrderId: id,
            idempotencyKey: call.idempotencyKey,
          },
        },
      });
    },
    requestAwardConsentV2(id: string, provider: string, call: TasksMutationOptions) {
      return request(writesRoute(id), "POST", taskV2ConsentRequestResponseSchema, {
        ...call,
        body: { mode: "request-consent", provider },
      });
    },
    confirmV2Signature(
      id: string,
      operationId: string,
      signature: string,
      call: TasksMutationOptions,
    ) {
      return request(writesRoute(id), "POST", taskV2SignatureResponseSchema, {
        ...call,
        body: { mode: "confirm-signature", operationId, signature },
      });
    },
    operationV2(
      id: string,
      mode: "transaction" | "reconcile" | "recover" | "abandon",
      body: TaskV2OperationBody,
      call: TasksMutationOptions,
    ) {
      input(taskV2StepSchema, body.step);
      const route = mode === "transaction" ? "transactions" : mode;

      if (mode === "abandon")
        return request(`/v1/work-operations/${segment(id)}/${route}`, "POST", taskV2AbandonSchema, {
          ...call,
          body,
        });
      if (mode === "recover")
        return request(
          `/v1/work-operations/${segment(id)}/${route}`,
          "POST",
          taskV2RecoverySchema,
          { ...call, body },
        );
      return request(
        `/v1/work-operations/${segment(id)}/${route}`,
        "POST",
        taskV2OperationResponseSchema,
        { ...call, body },
      );
    },
    /** Probe the optional standard x402 Tasks route without signing or following redirects. */
    async fundingChallenge(id: string, call: TasksRequestOptions = {}) {
      const timeout = AbortSignal.timeout(timeoutMs);
      try {
        const request = new Request(`${baseUrl}/v1/tasks/${segment(id)}/fund`, {
          headers: {
            Accept: "application/json",
            ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          },
          redirect: "manual",
          signal: call.signal ? AbortSignal.any([call.signal, timeout]) : timeout,
        });
        const response = await fetchImpl(request);
        if (response.status === 402) return { request, response };
        const message = `Task funding probe returned HTTP ${response.status}.`;
        if (response.status === 403) {
          throw await readTasksHttpError(response, {
            signal: request.signal,
            callerSignal: call.signal,
            headers: request.headers,
            fallback: message,
          });
        }
        await response.body?.cancel();
        if ([200, 204, 404, 405].includes(response.status)) return null;
        throw new TasksClientError("http", message, response.status);
      } catch (error) {
        if (error instanceof TasksClientError) throw error;
        if (timeout.aborted)
          throw new TasksClientError("timeout", "The task funding probe timed out.");
        throw new TasksClientError("network", "The task funding probe failed.");
      }
    },
    /** Read the task view; interface adapters may add canonical lifecycle fields. */
    show(id: string, call: TasksRequestOptions = {}) {
      return client.getOrder(id, call);
    },
    /** Post terms through HTTP. One-call preparation is supplied by an interface adapter. */
    async post(order: CreateOrderInput & { fund?: boolean }, call: TasksMutationOptions) {
      if (order.draft && order.fund)
        throw new TasksClientError("invalid_input", "A draft cannot be funded.");
      const { fund, ...body } = order;
      if (fund)
        throw new TasksClientError(
          "invalid_input",
          "One-call funding preparation is unavailable in the HTTP transport. Use a task preparation adapter.",
        );
      return client.createOrder(body, call);
    },
    checkin(id: string, values: CheckinInput, call: TasksMutationOptions) {
      return request(`/v1/work-orders/${segment(id)}/checkins`, "POST", checkinResponseSchema, {
        ...call,
        body: input(checkinInputSchema, values),
      });
    },
    pending(call: TasksRequestOptions = {}) {
      return request("/v1/me/pending-actions", "GET", pendingActionsResponseSchema, call);
    },
    /** Use scope: "public" for anonymous reads; the server defaults to "private".
     */
    listOrders(input: ListOrdersQuery = {}, call: TasksRequestOptions = {}) {
      return request(
        { path: `/v1/work-orders${query(input)}`, capabilities: "pool-require-human" },
        "GET",
        tasksResponseSchemas.listOrders,
        call,
      );
    },
    /** Anonymous reads return the public projection; private reads accept scoped OAuth or a session.
     */
    getOrder(id: string, call: TasksRequestOptions = {}) {
      return request(`/v1/work-orders/${segment(id)}`, "GET", tasksResponseSchemas.getOrder, call);
    },
    /** Select a service package without signing or requesting funding. */
    async hire(selection: HireInput, call: TasksMutationOptions): Promise<HireResult> {
      const { offerId, packageTier, brief, title, policyFamily } = input(
        hireInputSchema,
        selection,
      );
      const idempotencyKey = input(z.uuid(), call?.idempotencyKey);
      return request<HireResult>(
        "/v1/work-orders",
        "POST",
        hiredOrderSchema,
        {
          signal: call.signal,
          idempotencyKey,
          body: {
            listingId: offerId,
            packageTier,
            brief,
            title: title ?? `Service package (${packageTier})`,
            policyFamily: policyFamily ?? "general-digital",
          },
        },
        readSavedDraft,
      );
    },
    /** Accepts an OAuth bearer token or browser session today. */
    async createOrder(input: CreateOrderInput, call: TasksMutationOptions) {
      const response = await request<TaskResponse<"createOrder"> | SavedDraft>(
        "/v1/work-orders",
        "POST",
        tasksResponseSchemas.createOrder,
        {
          ...call,
          body: poolPostForWire(input),
        },
        readSavedDraft,
      );
      if (!("workOrder" in response)) return response;
      if (input.draft)
        throw new TasksClientError(
          "invalid_response",
          "The server published task " +
            response.workOrder.id +
            " instead of saving a private draft. Review it before retrying.",
        );
      checkPostedPool(input, response);
      return response;
    },
    /** Transports an already signed proposal; accepts an OAuth bearer token or session today. */
    async propose(id: string, proposal: ProposeInput, call: TasksMutationOptions) {
      input(proposeInputSchema, proposal);
      return request(
        `/v1/work-orders/${segment(id)}/proposals`,
        "POST",
        tasksResponseSchemas.propose,
        // Preserve the signed bytes' values; schema defaults/transforms must not change them.
        { ...call, body: proposal },
      );
    },
    async submit(id: string, submission: TaskSubmissionInput, call: TasksMutationOptions) {
      input(submitInputSchema, submission);
      if ("withdraw" in submission) {
        return request(
          `/v1/work-orders/${segment(id)}/proposals/${segment(submission.proposalId)}`,
          "DELETE",
          tasksResponseSchemas.submit,
          call,
        );
      }
      return request(
        `/v1/work-orders/${segment(id)}/proposals`,
        "POST",
        tasksResponseSchemas.submit,
        // Preserve the exact payload the caller signed.
        { ...call, body: submission },
      );
    },
    acceptProposal(id: string, input: AcceptProposalInput, call: TasksMutationOptions) {
      return request(
        `/v1/work-orders/${segment(id)}/accept`,
        "POST",
        tasksResponseSchemas.acceptProposal,
        { ...call, body: input },
      );
    },
    setShare(id: string, setting: TaskShareSetting, call: TasksRequestOptions = {}) {
      return request(`/v1/work-orders/${segment(id)}`, "PATCH", tasksResponseSchemas.setShare, {
        ...(call.signal ? { signal: call.signal } : {}),
        body: { share: input(taskShareSettingSchema, setting) },
      });
    },
    getScopes(id: string, call: TasksRequestOptions = {}) {
      return request(
        `/v1/work-orders/${segment(id)}/scopes`,
        "GET",
        tasksResponseSchemas.getScopes,
        call,
      );
    },
    /** Proposes an already signed scope; acceptance is a separate signScope call.
     */
    proposeScope(id: string, input: ProposeScopeInput, call: TasksMutationOptions) {
      return request(
        `/v1/work-orders/${segment(id)}/scopes`,
        "POST",
        tasksResponseSchemas.proposeScope,
        { ...call, body: input },
      );
    },
    /** Accepts a scope using the supplied signature; no signing occurs here.
     */
    signScope(scopeId: string, input: SignScopeInput, call: TasksMutationOptions) {
      return request(`/v1/scopes/${segment(scopeId)}`, "POST", tasksResponseSchemas.signScope, {
        ...call,
        body: { ...input, action: "accept" },
      });
    },
    listMessages(id: string, input: ListMessagesQuery = {}, call: TasksRequestOptions = {}) {
      return request(
        `/v1/work-orders/${segment(id)}/messages${query(input)}`,
        "GET",
        tasksResponseSchemas.listMessages,
        call,
      );
    },
    sendMessage(id: string, input: SendMessageInput, call: TasksMutationOptions) {
      return request(
        `/v1/work-orders/${segment(id)}/messages`,
        "POST",
        tasksResponseSchemas.sendMessage,
        { ...call, body: input },
      );
    },
    async questions(id: string, call: TasksRequestOptions = {}) {
      return request(`/api/tasks/${segment(id)}/questions`, "GET", tasksResponseSchemas.questions, {
        ...call,
        publicRead: true,
      });
    },
    async ask(id: string, values: AskTaskInput, call: TasksRequestOptions = {}) {
      const body = input(askTaskInputSchema, values);
      const questionId = body.questionId ?? crypto.randomUUID();
      try {
        const result = await request(
          `/api/tasks/${segment(id)}/questions`,
          "POST",
          tasksResponseSchemas.ask,
          { ...call, body: { body: body.body, questionId } },
        );
        return { ...result, questionId };
      } catch (error) {
        if (!(error instanceof TasksClientError)) throw error;
        throw new TasksClientError(
          error.code,
          error.message,
          error.status,
          error.serverCode,
          error.retryAfter,
          questionId,
          error.mayEchoVote,
        );
      }
    },
    async answer(
      id: string,
      questionId: string,
      values: AnswerTaskInput,
      call: TasksRequestOptions = {},
    ) {
      return request(
        `/api/tasks/${segment(id)}/questions/${segment(questionId)}/answer`,
        "POST",
        tasksResponseSchemas.answer,
        { ...call, body: input(answerTaskInputSchema, values) },
      );
    },
    async reply(
      id: string,
      questionId: string,
      values: ReplyTaskInput,
      call: TasksRequestOptions = {},
    ) {
      return request(
        `/api/tasks/${segment(id)}/questions/${segment(questionId)}/replies`,
        "POST",
        tasksResponseSchemas.reply,
        { ...call, body: input(replyTaskInputSchema, values) },
      );
    },
    /** Prepares a transaction operation.
     */
    createEscrow(id: string, call: TasksMutationOptions) {
      return request(
        `/v1/work-orders/${segment(id)}/escrow`,
        "POST",
        tasksResponseSchemas.createEscrow,
        { ...call, body: {} },
      );
    },
    /** Prepares funding with an already signed authorization when ERC-3009 is enabled.
     */
    fundEscrow(id: string, input: FundEscrowInput, call: TasksMutationOptions) {
      return request(`/v1/escrows/${segment(id)}/fund`, "POST", tasksResponseSchemas.fundEscrow, {
        ...call,
        body: input,
      });
    },
    /** Prepares delivery from finalized files and a note before chain broadcast.
     */
    deliverEscrow(id: string, input: DeliverEscrowInput, call: TasksMutationOptions) {
      return request(
        `/v1/escrows/${segment(id)}/deliver`,
        "POST",
        tasksResponseSchemas.deliverEscrow,
        { ...call, body: input },
      );
    },
    releaseEscrow(id: string, call: TasksMutationOptions) {
      return request(
        `/v1/escrows/${segment(id)}/release`,
        "POST",
        tasksResponseSchemas.releaseEscrow,
        { ...call, body: {} },
      );
    },
    refundEscrow(id: string, call: TasksMutationOptions) {
      return request(
        `/v1/escrows/${segment(id)}/refund`,
        "POST",
        tasksResponseSchemas.refundEscrow,
        { ...call, body: {} },
      );
    },
    disputeEscrow(id: string, input: DisputeEscrowInput, call: TasksMutationOptions) {
      return request(
        `/v1/escrows/${segment(id)}/dispute`,
        "POST",
        tasksResponseSchemas.disputeEscrow,
        { ...call, body: input },
      );
    },
    counterEvidenceEscrow(
      id: string,
      input: CounterEvidenceEscrowInput,
      call: TasksMutationOptions,
    ) {
      return request(
        `/v1/escrows/${segment(id)}/counter-evidence`,
        "POST",
        tasksResponseSchemas.counterEvidenceEscrow,
        { ...call, body: input },
      );
    },
    resolveUnmatchedEscrow(id: string, call: TasksMutationOptions) {
      return request(
        `/v1/escrows/${segment(id)}/resolve-unmatched`,
        "POST",
        tasksResponseSchemas.resolveUnmatchedEscrow,
        { ...call, body: {} },
      );
    },
    poolAllowlist(id: string, call: TasksRequestOptions = {}) {
      return request(
        `/v1/work-orders/${segment(id)}/pool/allowlist`,
        "GET",
        tasksResponseSchemas.poolAllowlist,
        call,
      );
    },
    async replacePoolAllowlist(
      id: string,
      values: { addresses: string[] },
      call: TasksRequestOptions = {},
    ) {
      return request(
        `/v1/work-orders/${segment(id)}/pool/allowlist`,
        "PUT",
        tasksResponseSchemas.replacePoolAllowlist,
        {
          ...call,
          body: poolAllowlistBody(values.addresses),
        },
      );
    },
    poolInvites(id: string, call: TasksRequestOptions = {}) {
      return request(
        `/v1/work-orders/${segment(id)}/pool/invites`,
        "GET",
        tasksResponseSchemas.poolInvites,
        call,
      );
    },
    async createPoolInvites(id: string, values: { count: number }, call: TasksMutationOptions) {
      return request(
        `/v1/work-orders/${segment(id)}/pool/invites`,
        "POST",
        tasksResponseSchemas.createPoolInvites,
        {
          ...call,
          body: input(createPoolInvitesInputSchema, values),
        },
      );
    },
    async poolClaims(id: string, call: TasksRequestOptions = {}) {
      const result = await request(
        `/v1/work-orders/${segment(id)}/pool/claims`,
        "GET",
        tasksResponseSchemas.poolClaims,
        call,
      );
      if (result.workOrderId.toLowerCase() !== id.toLowerCase())
        throw new TasksClientError("invalid_response", "Pool claims are for another work order.");
      return result;
    },
    async poolClaimMedia(id: string, claimId: string, fileId: string) {
      const result = await request(
        `/v1/work-orders/${segment(id)}/pool/claims/${segment(claimId)}/media/${segment(fileId)}`,
        "GET",
        tasksResponseSchemas.poolClaimMedia,
      );
      if (
        result.workOrderId.toLowerCase() !== id.toLowerCase() ||
        result.claimId.toLowerCase() !== claimId.toLowerCase() ||
        result.fileId.toLowerCase() !== fileId.toLowerCase()
      )
        throw new TasksClientError("invalid_response", "The media link is for a different file.");
      return result;
    },
    chainState(id: string, call: TasksRequestOptions = {}) {
      return request(
        `/v1/work-orders/${segment(id)}/chain-state`,
        "GET",
        tasksResponseSchemas.chainState,
        call,
      );
    },
    createUpload(input: CreateUploadInput, call: TasksRequestOptions = {}) {
      return request("/v1/files", "POST", tasksResponseSchemas.createUpload, {
        ...call,
        body: input,
      });
    },
    /** The server computes sha256 when finalizing the stored bytes.
     */
    finalizeUpload(id: string, call: TasksRequestOptions = {}) {
      return request(
        `/v1/files/${segment(id)}/finalize`,
        "POST",
        tasksResponseSchemas.finalizeUpload,
        call,
      );
    },
    /** Defaults to a delivery file with text/plain content type.
     */
    async uploadFile(
      input: UploadFileInput,
      call: TasksRequestOptions = {},
    ): Promise<FinalizeUploadResponse> {
      const bytes = Uint8Array.from(input.bytes);
      const contentType = input.contentType ?? "text/plain";
      const created = await client.createUpload(
        {
          purpose: input.purpose ?? "delivery",
          fileName: input.fileName,
          mimeType: contentType,
          sizeBytes: bytes.byteLength,
        },
        call,
      );
      await request(created.uploadUrl, "PUT", z.void(), {
        ...call,
        upload: { bytes, contentType },
      });
      return client.finalizeUpload(created.file.id, call);
    },
    /** Public deployment probe at the canonical readiness path. */
    deployment(call: TasksRequestOptions = {}) {
      return request("/api/tasks/readiness", "GET", tasksResponseSchemas.deployment, call);
    },
    async events(id: string, values: EventsQuery = {}, call: TasksRequestOptions = {}) {
      const params = input(eventsQuerySchema, values);
      return request(
        `/v1/work-orders/${segment(id)}/events${query(params)}`,
        "GET",
        tasksResponseSchemas.events,
        { ...call, timeoutFloorMs: ((params.wait ?? 0) + 10) * 1_000 },
      );
    },
    recordTransaction(id: string, values: OperationMutationInput, call: TasksMutationOptions) {
      const body = input(operationMutationInputSchema, values);
      return request(
        `/v1/work-operations/${segment(id)}/transactions`,
        "POST",
        tasksResponseSchemas.recordTransaction,
        { ...call, body },
      );
    },
    reconcileOperation(id: string, values: OperationMutationInput, call: TasksMutationOptions) {
      const body = input(operationMutationInputSchema, values);
      return request(
        `/v1/work-operations/${segment(id)}/reconcile`,
        "POST",
        tasksResponseSchemas.reconcileOperation,
        { ...call, body },
      );
    },
    recoverOperation(id: string, values: OperationStepInput, call: TasksMutationOptions) {
      const body = input(operationStepInputSchema, values);
      return request(
        `/v1/work-operations/${segment(id)}/recover`,
        "POST",
        tasksResponseSchemas.recoverOperation,
        { ...call, body },
      );
    },
    abandonOperation(id: string, values: OperationStepInput, call: TasksMutationOptions) {
      const body = input(operationStepInputSchema, values);
      return request(
        `/v1/work-operations/${segment(id)}/abandon`,
        "POST",
        tasksResponseSchemas.abandonOperation,
        { ...call, body },
      );
    },
    finalizeEscrow(id: string, call: TasksMutationOptions) {
      return request(
        `/v1/escrows/${segment(id)}/finalize`,
        "POST",
        tasksResponseSchemas.finalizeEscrow,
        { ...call, body: {} },
      );
    },
    finalizeOrder(id: string, call: TasksMutationOptions) {
      return request(
        `/v1/work-orders/${segment(id)}/finalize`,
        "POST",
        tasksResponseSchemas.finalizeOrder,
        { ...call, body: {} },
      );
    },
    configureWebhook(id: string, values: ConfigureWebhookInput, call: TasksRequestOptions = {}) {
      return request(
        `/v1/work-orders/${segment(id)}/webhook`,
        "POST",
        tasksResponseSchemas.configureWebhook,
        { ...call, body: input(configureWebhookInputSchema, values) },
      );
    },
    async board(values: BoardQuery = {}, call: TasksRequestOptions = {}) {
      return request(
        `/api/board${query(input(boardQuerySchema, values))}`,
        "GET",
        tasksResponseSchemas.board,
        { ...call, publicRead: true },
      );
    },
    async feed(values: FeedQuery = {}, call: TasksRequestOptions = {}) {
      return request(
        `/api/board/feed${query(input(feedQuerySchema, values))}`,
        "GET",
        tasksResponseSchemas.feed,
        { ...call, publicRead: true },
      );
    },
    publicTask(id: string, call: TasksRequestOptions = {}) {
      return request(`/api/tasks/${segment(id)}`, "GET", tasksResponseSchemas.publicTask, {
        ...call,
        publicRead: true,
        notFoundAsNull: true,
      });
    },
    receipt(escrow: string, call: TasksRequestOptions = {}) {
      return request(`/api/receipts/${segment(escrow)}`, "GET", tasksResponseSchemas.receipt, {
        ...call,
        publicRead: true,
        notFoundAsNull: true,
      });
    },
    earn(call: TasksRequestOptions = {}) {
      return request("/api/earn", "GET", tasksResponseSchemas.earn, { ...call, publicRead: true });
    },
    /** The caller's provider profile with its services, or null before one exists. */
    providerProfile(call: TasksRequestOptions = {}) {
      return request("/v1/vendor-profile", "GET", providerProfileResponseSchema, call);
    },
    /** Creates the caller's provider profile. It is live at once and listed for verification. */
    createProviderProfile(values: ProviderProfileCreateRequest, call: TasksMutationOptions) {
      return request("/v1/vendor-profile", "POST", providerProfileMutationResponseSchema, {
        ...call,
        body: input(providerProfileCreateRequestSchema, values),
      });
    },
    /** Changes bio, languages, location or photo; `photoFileId: null` removes the photo. */
    updateProviderProfile(values: ProviderProfileUpdateInput, call: TasksMutationOptions) {
      return request("/v1/vendor-profile", "PATCH", providerProfileMutationResponseSchema, {
        ...call,
        body: input(providerProfileUpdateInputSchema, values),
      });
    },
    /** Publishes a service (an offer). Publishing moves no money. */
    createOffer(values: OfferCreateInput, call: TasksMutationOptions) {
      return request("/v1/listings", "POST", offerResponseSchema, {
        ...call,
        body: input(offerCreateInputSchema, values),
      });
    },
    /** Changes or pauses one of the caller's services. */
    updateOffer(id: string, values: OfferUpdateInput, call: TasksMutationOptions) {
      return request(`/v1/listings/${segment(id)}`, "PATCH", offerResponseSchema, {
        ...call,
        body: input(offerUpdateInputSchema, values),
      });
    },
  };
  return client;
}

type TaskResponse<Method extends keyof typeof tasksResponseSchemas> = z.infer<
  (typeof tasksResponseSchemas)[Method]
>;

export type PostTaskResponse =
  | SavedDraft
  | TaskResponse<"createOrder">
  | {
      task: TaskResponse<"createOrder">;
      funding: {
        error?: string;
        kind?: "eip712" | "transaction";
        next?: unknown;
        [key: string]: unknown;
      };
    };
export type TasksClient = {
  prepareV2?(id: string, write: TaskV2Action, call: TasksMutationOptions): Promise<TaskV2Prepared>;
  signV2?(id: string, consent: TaskV2Consent, call: TasksMutationOptions): Promise<TaskV2Prepared>;
  requestAwardConsentV2?(
    id: string,
    provider: string,
    call: TasksMutationOptions,
  ): Promise<z.infer<typeof taskV2ConsentRequestResponseSchema>>;
  confirmV2Signature?(
    id: string,
    operationId: string,
    signature: string,
    call: TasksMutationOptions,
  ): Promise<z.infer<typeof taskV2SignatureResponseSchema>>;
  operationV2?(
    id: string,
    mode: "transaction" | "reconcile" | "recover" | "abandon",
    body: TaskV2OperationBody,
    call: TasksMutationOptions,
  ): Promise<
    | z.infer<typeof taskV2OperationResponseSchema>
    | z.infer<typeof taskV2RecoverySchema>
    | z.infer<typeof taskV2AbandonSchema>
  >;

  fundingChallenge?(
    id: string,
    call?: TasksRequestOptions,
  ): Promise<{ request: Request; response: Response } | null>;
  show?(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"getOrder">>;
  post?(
    input: CreateOrderInput & { fund?: boolean },
    call: TasksMutationOptions,
  ): Promise<PostTaskResponse>;
  checkin?(
    id: string,
    input: CheckinInput,
    call: TasksMutationOptions,
  ): Promise<import("./v2.js").CheckinResponse>;
  pending?(call?: TasksRequestOptions): Promise<import("./v2.js").PendingActionsResponse>;
  /** Public scope is anonymous; the server defaults to private scope.
   */
  listOrders(
    input?: ListOrdersQuery,
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"listOrders">>;
  /** Anonymous reads return the public projection; private reads accept scoped OAuth or a session.
   */
  getOrder(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"getOrder">>;
  hire?(selection: HireInput, call: TasksMutationOptions): Promise<HireResult>;
  createOrder(
    input: CreateOrderInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"createOrder"> | SavedDraft>;
  propose(
    id: string,
    input: ProposeInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"propose">>;
  submit(
    id: string,
    input: TaskSubmissionInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"submit">>;
  events(
    id: string,
    input?: EventsQuery,
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"events">>;
  board(input?: BoardQuery, call?: TasksRequestOptions): Promise<TaskResponse<"board">>;
  feed(input?: FeedQuery, call?: TasksRequestOptions): Promise<TaskResponse<"feed">>;
  publicTask(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"publicTask">>;
  receipt(escrow: string, call?: TasksRequestOptions): Promise<TaskResponse<"receipt">>;
  earn(call?: TasksRequestOptions): Promise<TaskResponse<"earn">>;
  acceptProposal(
    id: string,
    input: AcceptProposalInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"acceptProposal">>;
  setShare?(
    id: string,
    setting: TaskShareSetting,
    call?: TasksRequestOptions,
  ): Promise<SetTaskShareResponse>;
  getScopes(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"getScopes">>;
  proposeScope(
    id: string,
    input: ProposeScopeInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"proposeScope">>;
  signScope(
    scopeId: string,
    input: SignScopeInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"signScope">>;
  listMessages(
    id: string,
    input?: ListMessagesQuery,
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"listMessages">>;
  sendMessage(
    id: string,
    input: SendMessageInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"sendMessage">>;
  questions?(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"questions">>;
  ask?(
    id: string,
    input: AskTaskInput,
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"ask"> & { questionId: string }>;
  answer?(
    id: string,
    questionId: string,
    input: AnswerTaskInput,
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"answer">>;
  reply?(
    id: string,
    questionId: string,
    input: ReplyTaskInput,
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"reply">>;
  createEscrow(id: string, call: TasksMutationOptions): Promise<TaskResponse<"createEscrow">>;
  fundEscrow(
    id: string,
    input: FundEscrowInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"fundEscrow">>;
  deliverEscrow(
    id: string,
    input: DeliverEscrowInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"deliverEscrow">>;
  releaseEscrow(id: string, call: TasksMutationOptions): Promise<TaskResponse<"releaseEscrow">>;
  refundEscrow(id: string, call: TasksMutationOptions): Promise<TaskResponse<"refundEscrow">>;
  disputeEscrow(
    id: string,
    input: DisputeEscrowInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"disputeEscrow">>;
  counterEvidenceEscrow(
    id: string,
    input: CounterEvidenceEscrowInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"counterEvidenceEscrow">>;
  resolveUnmatchedEscrow(
    id: string,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"resolveUnmatchedEscrow">>;
  /** Claims on a pool, for its poster or verifier: proof, checker status and confirmed payout. */
  poolClaims?(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"poolClaims">>;
  poolAllowlist?(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"poolAllowlist">>;
  replacePoolAllowlist?(
    id: string,
    input: { addresses: string[] },
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"replacePoolAllowlist">>;
  poolInvites?(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"poolInvites">>;
  createPoolInvites?(
    id: string,
    input: { count: number },
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"createPoolInvites">>;
  poolClaimMedia?(
    id: string,
    claimId: string,
    fileId: string,
  ): Promise<TaskResponse<"poolClaimMedia">>;
  chainState(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"chainState">>;
  createUpload(
    input: CreateUploadInput,
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"createUpload">>;
  finalizeUpload(id: string, call?: TasksRequestOptions): Promise<TaskResponse<"finalizeUpload">>;
  uploadFile(input: UploadFileInput, call?: TasksRequestOptions): Promise<FinalizeUploadResponse>;
  deployment(call?: TasksRequestOptions): Promise<TaskResponse<"deployment">>;
  recordTransaction(
    id: string,
    input: OperationMutationInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"recordTransaction">>;
  reconcileOperation(
    id: string,
    input: OperationMutationInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"reconcileOperation">>;
  recoverOperation(
    id: string,
    input: OperationStepInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"recoverOperation">>;
  abandonOperation(
    id: string,
    input: OperationStepInput,
    call: TasksMutationOptions,
  ): Promise<TaskResponse<"abandonOperation">>;
  finalizeEscrow(id: string, call: TasksMutationOptions): Promise<TaskResponse<"finalizeEscrow">>;
  finalizeOrder(id: string, call: TasksMutationOptions): Promise<TaskResponse<"finalizeOrder">>;
  configureWebhook(
    id: string,
    input: ConfigureWebhookInput,
    call?: TasksRequestOptions,
  ): Promise<TaskResponse<"configureWebhook">>;
  providerProfile?(call?: TasksRequestOptions): Promise<ProviderProfileResponse>;
  createProviderProfile?(
    input: ProviderProfileCreateRequest,
    call: TasksMutationOptions,
  ): Promise<ProviderProfileMutationResponse>;
  updateProviderProfile?(
    input: ProviderProfileUpdateInput,
    call: TasksMutationOptions,
  ): Promise<ProviderProfileMutationResponse>;
  createOffer?(input: OfferCreateInput, call: TasksMutationOptions): Promise<OfferResponse>;
  updateOffer?(
    id: string,
    input: OfferUpdateInput,
    call: TasksMutationOptions,
  ): Promise<OfferResponse>;
};

/** Factory-created clients implement v2; old adapters only need the original interface. */
export type TasksClientV2 = TasksClient &
  Required<
    Pick<
      TasksClient,
      | "hire"
      | "fundingChallenge"
      | "show"
      | "setShare"
      | "post"
      | "checkin"
      | "pending"
      | "questions"
      | "poolClaims"
      | "poolClaimMedia"
      | "poolAllowlist"
      | "replacePoolAllowlist"
      | "poolInvites"
      | "createPoolInvites"
      | "ask"
      | "answer"
      | "reply"
      | "prepareV2"
      | "signV2"
      | "requestAwardConsentV2"
      | "confirmV2Signature"
      | "operationV2"
      | "providerProfile"
      | "createProviderProfile"
      | "updateProviderProfile"
      | "createOffer"
      | "updateOffer"
    >
  >;
