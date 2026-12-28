import { taskReadWithoutBallots } from "@vapi-network/core/tasks";
import { describe, expect, it, vi } from "vitest";
import { createHostedTasksClient } from "./tasks-client.js";
import { v2Terms, v2Lifecycle, v2NextAction } from "../../core/src/tasks/fixtures/tasks-v2.js";
const ID = "11111111-1111-4111-8111-111111111111";
const KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW = "2026-10-08T12:00:00.000Z";
const privateOrder = {
  version: "work-order-view-v1",
  id: ID,
  state: "open",
  title: "Build a page",
  description: "Build a working page",
  policyFamily: "general-digital",
  listingDeliveryTimeSeconds: null,
  clientAddress: "0x1111111111111111111111111111111111111111",
  invitedProviderAddress: null,
  acceptedProposalId: null,
  threadId: null,
  role: "client",
  canFinalize: false,
  proposals: [],
  milestones: [],
  events: [],
  review: null,
  publishedAt: NOW,
  completedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
};
function json(value: unknown, init?: ResponseInit) {
  return Response.json(value, init);
}
function recordedFetch(...responses: Response[]) {
  const requests: Request[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    requests.push(new Request(input, init));
    const response = responses.shift();
    if (!response) throw new Error("No recorded response");
    return response;
  });
  return { fetch, requests };
}
async function requestBody(request: Request): Promise<unknown> {
  return request.clone().json();
}

describe("hosted Tasks views and preparation", () => {
  it("transports canonical lifecycle and next action through the hosted read model", async () => {
    const value = {
      workOrder: { ...privateOrder, terms: v2Terms },
      lifecycle: v2Lifecycle,
      nextAction: v2NextAction,
    };
    const recorder = recordedFetch(
      json({ jsonrpc: "2.0", id: 1, result: { structuredContent: value } }),
    );
    const result = await createHostedTasksClient({
      baseUrl: "https://tasks.example",
      token: "token",
      fetch: recorder.fetch,
    }).show(ID);
    expect(result).toEqual(value);
    expect(await requestBody(recorder.requests[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tasks.show", arguments: { workOrderId: ID } },
    });
    expect(recorder.requests[0]!.headers.get("authorization")).toBe("Bearer token");
  });
  it("reads the lifecycle of a funded task, whose milestones vAPI keys by escrow index", async () => {
    // vAPI projects a task with an indexed escrow from chain state: milestones carry
    // their escrow index `i` and no milestone id.
    const lifecycle = {
      shape: "task",
      state: "Active",
      substate: "Disputed",
      milestones: [
        {
          i: 0,
          status: "disputed",
          amountBaseUnits: "30000000",
          dueAt: "2026-10-11T12:00:00.000Z",
          rejected: true,
          dispute: {
            state: "Raised",
            raisedBy: "worker",
            evidenceDueAt: "2026-10-12T12:00:00.000Z",
            awaitingCounterEvidence: true,
          },
        },
        { i: 1, status: "pending", amountBaseUnits: "20000000", dueAt: "2026-10-15T12:00:00.000Z" },
      ],
    };
    const value = { workOrder: privateOrder, lifecycle, nextAction: { action: "none" } };
    const recorder = recordedFetch(
      json({ jsonrpc: "2.0", id: 1, result: { structuredContent: value } }),
    );

    const result = await createHostedTasksClient({
      baseUrl: "https://tasks.example",
      token: "token",
      fetch: recorder.fetch,
    }).show(ID);

    expect(result).toEqual(value);
  });
  it.each(["cancel-offer", "pick_winners"])(
    "reads the hosted task view when the next action is %s",
    async (action) => {
      const value = { workOrder: privateOrder, lifecycle: null, nextAction: { action } };
      const recorder = recordedFetch(
        json({ jsonrpc: "2.0", id: 1, result: { structuredContent: value } }),
      );

      const result = await createHostedTasksClient({
        baseUrl: "https://tasks.example",
        token: "token",
        fetch: recorder.fetch,
      }).show(ID);

      expect(result).toEqual(value);
    },
  );
  it("still reads the hosted task view when vAPI names a next action this client does not know", async () => {
    const recorder = recordedFetch(
      json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          structuredContent: { workOrder: privateOrder, nextAction: { action: "future-action" } },
        },
      }),
    );

    const result = await createHostedTasksClient({
      baseUrl: "https://tasks.example",
      token: "token",
      fetch: recorder.fetch,
    }).show(ID);

    expect(result.workOrder.id).toBe(ID);
    expect(result.nextAction).toBeNull();
  });
  it("refuses a silent human check downgrade on hosted post", async () => {
    const recorder = recordedFetch(
      json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                task: { workOrder: privateOrder },
                funding: { error: "unavailable" },
              }),
            },
          ],
        },
      }),
    );
    const client = createHostedTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    });
    await expect(
      client.post(
        {
          title: "Record a proof",
          description: "Submit a working proof.",
          policyFamily: "general-digital",
          shape: "pool",
          fund: true,
          pool: { rewardPerClaimBaseUnits: "1", budgetBaseUnits: "2", requireHuman: true },
        },
        { idempotencyKey: KEY },
      ),
    ).rejects.toMatchObject({ code: "v2_plan_mismatch" });
    expect(await requestBody(recorder.requests[0]!)).toMatchObject({
      params: { arguments: { pool: { requireHuman: true } } },
    });
  });
  it("preserves the created task and the funding error from T7", async () => {
    const { v2FundingUnavailable } = await import("../../core/src/tasks/fixtures/tasks-v2.js");
    const response = { task: { workOrder: privateOrder }, funding: v2FundingUnavailable };
    const recorder = recordedFetch(
      json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: JSON.stringify(response) }] },
      }),
    );
    const result = await createHostedTasksClient({
      baseUrl: "https://tasks.example",
      fetch: recorder.fetch,
    }).post(
      {
        title: "Build a page",
        description: "Build a working page",
        policyFamily: "general-digital",
        shape: "task",
        fund: true,
      },
      { idempotencyKey: KEY },
    );
    expect(result).toEqual(response);
    expect(await requestBody(recorder.requests[0]!)).toMatchObject({
      params: { name: "tasks.post", arguments: { shape: "task", fund: true, idempotencyKey: KEY } },
    });
  });
});
describe("hosted Tasks drafts", () => {
  const post = {
    title: "Build a page",
    description: "Build a working page",
    policyFamily: "general-digital",
  } as const;
  const url = `https://tasks.example/orders/${ID}`;
  function client(...responses: Response[]) {
    const recorder = recordedFetch(...responses);
    return {
      requests: recorder.requests,
      tasks: createHostedTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch }),
    };
  }

  it("refuses to fund a draft before any request", async () => {
    const { tasks, requests } = client();
    await expect(
      tasks.post({ ...post, draft: true, fund: true }, { idempotencyKey: KEY }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });
  it.each([{ draft: true }, {}])("returns the saved draft for %j", async (options) => {
    const { tasks, requests } = client(
      json({ error: { code: "draft_saved" }, draftId: ID, url }, { status: 409 }),
    );
    await expect(tasks.post({ ...post, ...options }, { idempotencyKey: KEY })).resolves.toEqual({
      action: "draft_saved",
      draftId: ID,
      url,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get("Idempotency-Key")).toBe(KEY);
  });
  it("names the task that a server published instead of saving a draft", async () => {
    const { tasks } = client(json({ workOrder: privateOrder }));
    await expect(tasks.post({ ...post, draft: true }, { idempotencyKey: KEY })).rejects.toThrow(ID);
  });
});

describe("hosted Tasks error parity", () => {
  it("keeps the HTTP status and retry hint when reading a refusal fails", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error("Connection lost"));
      },
    });
    const fetch = recordedFetch(
      new Response(body, {
        status: 503,
        statusText: "Echo: hosted-secret",
        headers: { "Retry-After": "15" },
      }),
    ).fetch;
    const client = createHostedTasksClient({
      baseUrl: "https://tasks.example",
      fetch,
      token: "hosted-secret",
    });
    await expect(client.show(ID)).rejects.toMatchObject({
      code: "http",
      status: 503,
      message: "HTTP 503",
      retryAfter: "15",
    });
  });

  it.each(["HTTP", "tools/call", "JSON-RPC"])(
    "protects retry metadata and escapes unexpected refusal text over %s",
    async (transport) => {
      const token = "86400";
      const message = "Wait.\n\u001b\u202e";
      const text = JSON.stringify({ status: 429, message, retryAfter: token });
      const response =
        transport === "HTTP"
          ? new Response(text, { status: 429, headers: { "Retry-After": token } })
          : transport === "tools/call"
            ? json({ result: { isError: true, content: [{ type: "text", text }] } })
            : json({ error: { code: -32000, message: text } });
      const client = createHostedTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recordedFetch(response).fetch,
        token,
      });
      await expect(client.show(ID)).rejects.toMatchObject({
        status: 429,
        message: String.raw`Wait.\n\u001b\u202e`,
        retryAfter: undefined,
      });
    },
  );

  it.each([
    [
      "flat",
      JSON.stringify({ code: "worker_required", message: "A worker must act." }),
      "worker_required",
      "A worker must act.",
    ],
    [
      "nested",
      JSON.stringify({ error: { code: "worker_required", message: "A worker must act." } }),
      "worker_required",
      "A worker must act.",
    ],
    [
      "both",
      JSON.stringify({
        code: "flat_code",
        message: "Flat reason",
        error: { code: "worker_required", message: "A worker must act." },
      }),
      "worker_required",
      "A worker must act.",
    ],
    [
      "legacy string",
      JSON.stringify({ code: "worker_required", error: "A worker must act." }),
      "worker_required",
      "A worker must act.",
    ],
    ["plain text", "A worker must act.", undefined, "A worker must act."],
  ] as const)(
    "reads a %s refusal in HTTP and tools/call",
    async (_shape, text, serverCode, message) => {
      const fetch = recordedFetch(
        json({ result: { isError: true, content: [{ type: "text", text }] } }),
        new Response(text, { status: 422 }),
      ).fetch;
      const client = createHostedTasksClient({ baseUrl: "https://tasks.example", fetch });
      await expect(client.show(ID)).rejects.toMatchObject({ serverCode, message });
      await expect(client.show(ID)).rejects.toMatchObject({ status: 422, serverCode, message });
    },
  );

  it.each(["HTTP", "tools/call"])(
    "withholds a plain-text ballot beyond the %s display cutoff",
    async (transport) => {
      const salt = "ab".repeat(32);
      const body = `${"x".repeat(290)} ${salt}`;
      const response =
        transport === "HTTP"
          ? new Response(body, { status: 400 })
          : json({ result: { isError: true, content: [{ type: "text", text: body }] } });
      const client = createHostedTasksClient({
        baseUrl: "https://tasks.example",
        fetch: recordedFetch(response).fetch,
      });
      await expect(taskReadWithoutBallots("show", () => client.show(ID))).rejects.toMatchObject({
        message:
          "The hosted API returned an error for show (HTTP 400); its message was withheld because it may echo a vote. Retry the same command.",
      });
    },
  );

  it.each([
    ["configured newline", "secret-token\n", "Echo: secret-token", "not_allowed", "not_allowed"],
    ["echo whitespace", "secret-token", "Echo: \tsecret-token\n", "not_allowed", "not_allowed"],
    ["echo in code", "secret-token\n", "Denied", "secret-token", undefined],
    ["blank token", "   ", "Ordinary refusal", "not_allowed", "Ordinary refusal"],
    ["empty token", "", "Ordinary refusal", "not_allowed", "Ordinary refusal"],
  ] as const)(
    "protects a hosted refusal with %s",
    async (_name, token, message, code, expected) => {
      const text = JSON.stringify({ status: 403, code, message });
      const fetch = recordedFetch(
        json({ result: { isError: true, content: [{ type: "text", text }] } }),
      ).fetch;
      await expect(
        createHostedTasksClient({ baseUrl: "https://tasks.example", fetch, token }).show(ID),
      ).rejects.toMatchObject({
        status: 403,
        serverCode: expected === undefined ? undefined : code,
        message: expected ?? "tasks.show failed.",
      });
    },
  );

  it("renders a nested refusal without status on one line", async () => {
    const text = JSON.stringify({
      error: { code: "not_allowed", message: "Denied.\nSwitch wallets." },
    });
    const fetch = recordedFetch(
      json({ result: { isError: true, content: [{ type: "text", text }] } }),
    ).fetch;
    await expect(
      createHostedTasksClient({ baseUrl: "https://tasks.example", fetch }).show(ID),
    ).rejects.toMatchObject({
      status: 400,
      serverCode: "not_allowed",
      message: String.raw`Denied.\nSwitch wallets.`,
    });
  });

  it.each(["HTTP", "tools/call"])(
    "withholds a bearer echo in coded 403s over %s",
    async (transport) => {
      const token = "hosted-test-token";
      const error = { status: 403, code: "not_allowed", message: `This request sent ${token}.` };
      const response =
        transport === "HTTP"
          ? json(error, { status: 403 })
          : json({
              result: { isError: true, content: [{ type: "text", text: JSON.stringify(error) }] },
            });
      const recorder = recordedFetch(response);
      await expect(
        createHostedTasksClient({
          baseUrl: "https://tasks.example",
          fetch: recorder.fetch,
          token,
        }).show(ID),
      ).rejects.toMatchObject({
        status: 403,
        serverCode: "not_allowed",
        message: "not_allowed",
      });
      expect(recorder.requests[0]?.headers.get("Authorization")).toBe(`Bearer ${token}`);
    },
  );

  it.each([
    [401, "worker_required", "worker_required"],
    [403, undefined, "HTTP 403"],
  ] as const)("withholds HTTP %s authentication bodies", async (status, code, message) => {
    const fetch = recordedFetch(json({ code, message: "private detail" }, { status })).fetch;
    await expect(
      createHostedTasksClient({ baseUrl: "https://tasks.example", fetch }).show(ID),
    ).rejects.toMatchObject({ status, serverCode: code, message });
  });

  it.each([
    { status: 403, code: "insufficient_scope", message: "Task scope is required" },
    { status: 404, message: "Work order not found" },
    { status: 409, code: "busy", message: "Try again later", retryAfter: "2" },
  ])("preserves structured hosted status $status and error codes", async (error) => {
    const recorder = recordedFetch(
      json({
        jsonrpc: "2.0",
        id: 1,
        result: { isError: true, content: [{ type: "text", text: JSON.stringify(error) }] },
      }),
    );
    await expect(
      createHostedTasksClient({ baseUrl: "https://tasks.example", fetch: recorder.fetch }).show(ID),
    ).rejects.toMatchObject({
      status: error.status,
      serverCode: error.code,
      message: error.message,
      retryAfter: "retryAfter" in error ? error.retryAfter : undefined,
    });
  });
});
