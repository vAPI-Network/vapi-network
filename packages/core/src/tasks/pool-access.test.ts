import { describe, expect, it, vi } from "vitest";

import { createTasksClient, TasksClientError } from "./client.js";
import {
  createPoolInvitesTask,
  editPoolAllowlistTask,
  poolAllowlistTask,
  poolInvitesTask,
  replacePoolAllowlistTask,
} from "./pool-access.js";

const ID = "11111111-1111-4111-8111-111111111111";
const KEY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_KEY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BASE = "https://tasks.example/api";
const PATH = `/api/v1/work-orders/${ID}/pool`;
const A = `0x${"ab".repeat(20)}` as const;
const UPPER_A = `0x${"AB".repeat(20)}` as const;
const B = `0x${"cd".repeat(20)}` as const;
const C = `0x${"ef".repeat(20)}` as const;
const input = { id: ID };

function fixture(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const next = responses.shift();
    if (!next) throw new Error("Unexpected request");
    return next;
  });
  const ctx = {
    client: createTasksClient({ baseUrl: BASE, fetch, token: "poster-token" }),
    randomUUID: vi.fn(() => KEY),
    signInHint: "Sign in to Tasks.",
  };
  function requests() {
    return fetch.mock.calls.map(([url, init]) => {
      const headers = new Headers(init?.headers);
      return {
        path: new URL(String(url)).pathname,
        method: init?.method,
        bearer: headers.get("Authorization"),
        idempotencyKey: headers.get("Idempotency-Key"),
        contentType: headers.get("Content-Type"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
    });
  }
  return { ctx, fetch, requests };
}

function request(
  route: "allowlist" | "invites",
  method: "GET" | "PUT" | "POST",
  body?: object,
  idempotencyKey: string | null = null,
) {
  return {
    path: `${PATH}/${route}`,
    method,
    bearer: "Bearer poster-token",
    idempotencyKey,
    contentType: body ? "application/json" : null,
    body,
  };
}

describe("pool access", () => {
  it("reads the poster's allowlist", async () => {
    const { ctx, requests } = fixture(Response.json({ addresses: [UPPER_A] }));
    await expect(poolAllowlistTask(ctx, input)).resolves.toEqual({ addresses: [A] });
    expect(requests()).toEqual([request("allowlist", "GET")]);
  });

  it("replaces the allowlist with trimmed, case-insensitively unique addresses in input order", async () => {
    const { ctx, requests } = fixture(Response.json({ addresses: [A, B] }));
    const addresses = [` ${UPPER_A} `, B, A];
    await expect(replacePoolAllowlistTask(ctx, { ...input, addresses })).resolves.toEqual({
      addresses: [A, B],
    });
    expect(requests()).toEqual([request("allowlist", "PUT", { addresses: [A, B] })]);
  });

  it("lists invites with a required code and keeps other invite fields", async () => {
    const invites = [{ code: "legacy-code", metadata: { accepted: false } }];
    const { ctx, requests } = fixture(Response.json({ invites }));
    await expect(poolInvitesTask(ctx, input)).resolves.toEqual({ invites });
    expect(requests()).toEqual([request("invites", "GET")]);

    const malformed = fixture(Response.json({ invites: [{ metadata: {} }] }));
    await expect(poolInvitesTask(malformed.ctx, input)).rejects.toMatchObject({
      message: expect.stringContaining("invites.0.code"),
    });
  });

  it.each([1, 5000])("creates an invite batch of %s with the injected key", async (count) => {
    const codes = ["BOARD234"];
    const { ctx, requests } = fixture(Response.json({ codes }));
    await expect(createPoolInvitesTask(ctx, { ...input, count })).resolves.toEqual({
      codes,
      idempotencyKey: KEY,
    });
    expect(ctx.randomUUID).toHaveBeenCalledOnce();
    expect(requests()).toEqual([request("invites", "POST", { count }, KEY)]);
  });

  it("uses a caller key in place of randomness", async () => {
    const { ctx, requests } = fixture(Response.json({ codes: ["BOARD234"] }));
    await expect(
      createPoolInvitesTask(ctx, { ...input, count: 1, idempotencyKey: OTHER_KEY }),
    ).resolves.toMatchObject({ idempotencyKey: OTHER_KEY });
    expect(ctx.randomUUID).not.toHaveBeenCalled();
    expect(requests()).toEqual([request("invites", "POST", { count: 1 }, OTHER_KEY)]);
  });

  it("refuses a non-UUID key before sending", async () => {
    const { ctx, fetch } = fixture();
    await expect(
      createPoolInvitesTask(ctx, { ...input, count: 1, idempotencyKey: "key" }),
    ).rejects.toMatchObject({ code: "invalid_input", message: "Idempotency-Key must be a UUID." });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([0, 5001, 1.5])("refuses count %s before sending", async (count) => {
    const { ctx, fetch } = fixture();
    await expect(createPoolInvitesTask(ctx, { ...input, count })).rejects.toMatchObject({
      code: "invalid_input",
      message: "Invite count must be an integer from 1 to 5,000.",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports the first invalid address position without including the rejected value", async () => {
    const { ctx, fetch } = fixture();
    const rejected = `0x${"12".repeat(32)}`;
    await expect(
      replacePoolAllowlistTask(ctx, { ...input, addresses: [A, rejected, "bogus"] }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: "Invalid allowlist address at entry 2. Expected 0x followed by 40 hex digits.",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("enforces the serialized 256 KB limit before sending an allowlist write", async () => {
    const addresses = Array.from(
      { length: 5826 },
      (_, i) => `0x${i.toString(16).padStart(40, "0")}`,
    );
    const { ctx, fetch } = fixture(Response.json({ addresses: [] }));
    await expect(replacePoolAllowlistTask(ctx, { ...input, addresses })).rejects.toMatchObject({
      code: "invalid_input",
      message: "The allowlist body exceeds 256 KB. Nothing was sent.",
    });
    expect(fetch).not.toHaveBeenCalled();
    await replacePoolAllowlistTask(ctx, { ...input, addresses: addresses.slice(1) });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("reads then replaces the full list after a case-insensitive edit", async () => {
    const { ctx, requests } = fixture(
      Response.json({ addresses: [UPPER_A, B, C, A, B] }),
      Response.json({ addresses: [B, C, `0x${"1".repeat(40)}`] }),
    );
    const extra = `0x${"1".repeat(40)}`;
    await expect(
      editPoolAllowlistTask(ctx, { ...input, remove: [UPPER_A], add: [B, extra] }),
    ).resolves.toEqual({ addresses: [B, C, extra], added: [extra], removed: [A] });
    expect(requests()).toEqual([
      request("allowlist", "GET"),
      request("allowlist", "PUT", { addresses: [B, C, extra] }),
    ]);
  });

  it("skips PUT for a no-op edit", async () => {
    const { ctx, requests } = fixture(Response.json({ addresses: [UPPER_A, A] }));
    await expect(editPoolAllowlistTask(ctx, { ...input, add: [A], remove: [C] })).resolves.toEqual({
      addresses: [A],
      added: [],
      removed: [],
    });
    expect(requests()).toEqual([request("allowlist", "GET")]);
  });

  it("names both possible causes of pool_not_found and keeps the code", async () => {
    const { ctx } = fixture(Response.json({ error: { code: "pool_not_found" } }, { status: 404 }));
    await expect(poolAllowlistTask(ctx, input)).rejects.toMatchObject({
      code: "pool_not_found",
      message:
        "No pool with this ID was found for this wallet. An agent link cannot manage a pool's allowlist or invites yet. Use the owner's own sign-in or the website.",
    });
  });

  it.each([
    [409, "pool_required", "must be a reward pool"],
    [400, "invite_limit", "at most 5,000 invite codes in total"],
    [409, "idempotency_conflict", "repeat the original count"],
  ])("preserves %s %s and explains it", async (status, code, message) => {
    const { ctx } = fixture(Response.json({ error: { code } }, { status }));
    await expect(createPoolInvitesTask(ctx, { ...input, count: 1 })).rejects.toMatchObject({
      code,
      message: expect.stringContaining(message),
    });
  });

  it.each([
    [404, "Not found", "not_available", "pool-invites is not available on this server yet."],
    [405, "Method Not Allowed", "http_405", "Method Not Allowed"],
    [401, "Unauthorized", "not_signed_in", "pool-invites needs sign-in. Sign in to Tasks."],
  ])("handles plain-text %s", async (status, body, code, message) => {
    const { ctx } = fixture(new Response(body, { status }));
    await expect(poolInvitesTask(ctx, input)).rejects.toMatchObject({ code, message });
  });

  it("uses the existing scope diagnostic", async () => {
    const { ctx } = fixture(
      Response.json({ error: { code: "insufficient_scope" } }, { status: 403 }),
    );
    await expect(poolInvitesTask(ctx, input)).rejects.toMatchObject({
      code: "insufficient_scope",
      message: expect.stringContaining("lacks Tasks access"),
    });
  });

  it.each([409, 503])(
    "keeps the replay hint when an invite HTTP %s body cannot be read",
    async (status) => {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new Error("Connection lost"));
        },
      });
      const { ctx } = fixture(new Response(body, { status }));
      await expect(createPoolInvitesTask(ctx, { ...input, count: 1 })).rejects.toMatchObject({
        details: { idempotencyKey: KEY, retryArgs: { ...input, count: 1, idempotencyKey: KEY } },
      });
    },
  );

  it("does not suggest replay for a malformed invite refusal", async () => {
    const { ctx } = fixture();
    const createPoolInvites = vi
      .fn()
      .mockRejectedValue(new TasksClientError("invalid_response", "Invalid refusal", 409));
    const client = { ...ctx.client, createPoolInvites };
    await expect(
      createPoolInvitesTask({ ...ctx, client }, { ...input, count: 1 }),
    ).rejects.toMatchObject({
      code: "http_409",
      message: "Invalid refusal",
      details: undefined,
    });
    expect(createPoolInvites).toHaveBeenCalledOnce();
  });

  it("keeps the sent replay key and retry delay on a hosted chain_unavailable", async () => {
    const { ctx, requests } = fixture(
      Response.json(
        { error: { code: "chain_unavailable" } },
        { status: 503, headers: { "Retry-After": "60" } },
      ),
    );
    const failure = await createPoolInvitesTask(ctx, { ...input, count: 1 }).catch(
      (error: unknown) => error,
    );
    expect(requests()).toEqual([request("invites", "POST", { count: 1 }, KEY)]);
    expect(failure).toMatchObject({
      code: "chain_unavailable",
      details: {
        idempotencyKey: requests()[0]?.idempotencyKey,
        retryArgs: { ...input, count: 1, idempotencyKey: KEY },
        retryAfter: "60",
      },
    });
  });

  it.each([
    ["network", () => Promise.reject(new Error("Connection lost"))],
    ["timeout", () => Promise.reject(new DOMException("Timed out", "TimeoutError"))],
    ["http_502", async () => new Response("Bad Gateway", { status: 502 })],
    ["invalid_response", async () => new Response('{"codes":', { status: 200 })],
    ["invalid_response", async () => Response.json({ codes: ["wrong format"] })],
  ] as const)("replays the same body and key after %s", async (code, loseResponse) => {
    const codes = ["BOARD234"];
    const { ctx, fetch, requests } = fixture(Response.json({ codes }));
    fetch.mockImplementationOnce(loseResponse);
    const replay = { id: ID, count: 1, idempotencyKey: KEY };
    await expect(createPoolInvitesTask(ctx, { ...input, count: 1 })).rejects.toMatchObject({
      code,
      details: { idempotencyKey: KEY, retryArgs: replay },
      message: expect.stringContaining("Invite codes may or may not have been created"),
    });
    expect(fetch).toHaveBeenCalledOnce();

    await expect(createPoolInvitesTask(ctx, replay)).resolves.toEqual({
      codes,
      idempotencyKey: KEY,
    });
    expect(requests()).toEqual([
      request("invites", "POST", { count: 1 }, KEY),
      request("invites", "POST", { count: 1 }, KEY),
    ]);
    expect(ctx.randomUUID).toHaveBeenCalledOnce();
  });
});
