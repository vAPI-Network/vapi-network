import { z } from "zod";
import { createPublicFetch } from "@vapi-network/core";
import {
  createTasksClient,
  parseTasksRefusal,
  checkPostedPool,
  poolPostForWire,
  readTasksHttpError,
  tasksHttpError,
  TasksClientError,
  taskReadResponseSchema,
  taskPostResponseSchema,
  type TasksClientV2,
  type TasksClientOptions,
  type TasksRequestOptions,
} from "@vapi-network/core/tasks";

/** Enrich the HTTP SDK with the hosted canonical views and unsigned post intent.
 * MCP belongs to this interface package; signing and policy remain in core.
 */
export function createHostedTasksClient(options: TasksClientOptions): TasksClientV2 {
  const client = createTasksClient(options);
  const baseUrl = new URL(options.baseUrl).href.replace(/\/+$/u, "");
  const fetchImpl = options.fetch ?? createPublicFetch({ allowPrivateNetwork: false });
  async function request<T>(
    path: string,
    method: "POST",
    schema: z.ZodType<T>,
    call: TasksRequestOptions & { accept: string; body: unknown; idempotencyKey?: string },
  ): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
    const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
    try {
      const headers = new Headers({ Accept: call.accept, "Content-Type": "application/json" });
      if (options.token !== undefined) headers.set("Authorization", `Bearer ${options.token}`);
      if (call.idempotencyKey !== undefined) {
        if (!z.uuid().safeParse(call.idempotencyKey).success)
          throw new TasksClientError("invalid_input", "Idempotency-Key must be a UUID.");
        headers.set("Idempotency-Key", call.idempotencyKey);
      }
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: JSON.stringify(call.body),
        signal,
        redirect: "manual",
      });
      if (!response.ok)
        throw await readTasksHttpError(response, {
          signal,
          callerSignal: call.signal,
          idempotentWrite: call.idempotencyKey !== undefined,
          headers,
        });
      const raw = await response.text();
      signal.throwIfAborted();
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        /* The schema reports invalid success responses below. */
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success)
        throw new TasksClientError("invalid_response", "Invalid hosted Tasks response.");
      return parsed.data;
    } catch (error) {
      if (error instanceof TasksClientError) throw error;
      if (timeout.aborted) throw new TasksClientError("timeout", "The task request timed out.");
      throw new TasksClientError("network", "The hosted task request failed.");
    }
  }
  // The hosted read model and one-call post response are exposed through MCP.
  // Its stateless HTTP transport returns JSON; no bearer or signing material is
  // forwarded to another origin, and every request uses the same network guard.
  async function hosted<T>(
    name: string,
    args: object,
    schema: z.ZodType<T>,
    call: TasksRequestOptions = {},
  ): Promise<T> {
    const envelope = await request(
      "/mcp",
      "POST",
      z.object({
        result: z
          .object({
            structuredContent: z.unknown().optional(),
            content: z
              .array(z.object({ type: z.string(), text: z.string().optional() }))
              .optional(),
            isError: z.boolean().optional(),
          })
          .optional(),
        error: z.object({ code: z.number(), message: z.string() }).optional(),
      }),
      {
        ...call,
        accept: "application/json, text/event-stream",
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      },
    );
    const result = envelope.result;
    if (envelope.error || !result || result.isError) {
      const message =
        envelope.error?.message ??
        result?.content?.find((item) => item.type === "text")?.text ??
        `${name} failed.`;
      const refusal = parseTasksRefusal(message);
      const status =
        refusal.status ??
        (refusal.code === "insufficient_scope"
          ? 403
          : refusal.code === "not_found" || refusal.code === "work_order_not_found"
            ? 404
            : 400);
      throw tasksHttpError(status, refusal, `${name} failed.`, refusal.retryAfter, {
        bearerToken: options.token,
        singleLine: refusal.nested && refusal.status === undefined,
      });
    }
    let value = result.structuredContent;
    if (value === undefined) {
      try {
        value = JSON.parse(result.content?.find((item) => item.type === "text")?.text ?? "");
      } catch {
        throw new TasksClientError("invalid_response", `Invalid ${name} response.`);
      }
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success)
      throw new TasksClientError(
        "invalid_response",
        `Invalid ${name} response at ${parsed.error.issues[0]?.path.join(".") || "<root>"}.`,
      );
    return parsed.data;
  }

  return {
    ...client,
    show: (id, call = {}) =>
      hosted("tasks.show", { workOrderId: id }, taskReadResponseSchema, call),
    async post(order, call) {
      // Only funding needs the hosted preparation. The HTTP post reads saved drafts
      // and refuses a draft that asks for funding.
      if (!order.fund || order.draft) return client.post(order, call);
      const response = await hosted(
        "tasks.post",
        { ...poolPostForWire(order), idempotencyKey: call.idempotencyKey },
        taskPostResponseSchema,
        call,
      );
      checkPostedPool(order, "workOrder" in response ? response : response.task);
      return response;
    },
  };
}
