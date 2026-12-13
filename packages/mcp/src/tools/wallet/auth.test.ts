import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FILE_SECRET_STORE_PASSWORD_ENV,
  WalletStore,
  createFileSecretStore,
  fileSecretStore,
  getDefaultConfig,
  secretBackendPath,
  secretsFilePath,
  type SecretStore,
} from "@vapi-network/core";
import {
  DEFAULT_AGENT_SCOPES,
  pollDeviceLink,
  saveAgentLink,
  agentSecretAccounts,
  type DeviceLinkStart,
  type LinkResult,
} from "@vapi-network/core/agent-link";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createVapiServer, type VapiServerOptions } from "../../server.js";
import { authStatusTool } from "./auth.js";

const API_BASE = "https://api.vapinetwork.ai/";
const USER_CODE = "BCDF-GHJK";
const DEVICE_CODE = "device-code-that-must-stay-private";
const ACCESS_TOKEN = "access-token-that-must-stay-private";
const REFRESH_TOKEN = "refresh-token-that-must-stay-private";
const ROUTER_KEY = "router-key-that-must-stay-private";
const OWNER = "0x2222222222222222222222222222222222222222" as const;
const VERIFY_URL = `${API_BASE}link?code=BCDF-GHJK`;
const temporaryDirectories: string[] = [];
const secretStores = new Map<string, ReturnType<typeof secretStoreStub>>();
type AgentLinkOverrides = NonNullable<VapiServerOptions["agentLink"]>;
type StartDeviceLink = NonNullable<AgentLinkOverrides["startDeviceLink"]>;
type PollDeviceLink = NonNullable<AgentLinkOverrides["pollDeviceLink"]>;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories) secretStores.delete(directory);
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("auth.link", () => {
  it("rejects a hosted-invalid label before fetching", async () => {
    const { server, fetchImpl } = await authServer();
    const result = await server.callTool({
      name: "auth.link",
      arguments: { label: "release-smoke-0.19.0" },
    });
    expect(result).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "The agent link label must use lowercase letters, digits and hyphens, start with a letter or digit, and be at most 32 characters. Pass --label with a valid label.",
        },
      ],
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    await server.close();
  });

  it("returns one reusable public code, requests only default scopes, and never exposes a secret", async () => {
    const pending = deferred<LinkResult>();
    const startDeviceLink = vi.fn<StartDeviceLink>(async () => deviceStart());
    const pollDeviceLink = vi.fn<PollDeviceLink>(async () => await pending.promise);
    const { server, account, fetchImpl } = await authServer({
      startDeviceLink,
      pollDeviceLink,
    });

    const [first, second] = await Promise.all([
      server.callTool({ name: "auth.link", arguments: {} }),
      server.callTool({ name: "auth.link", arguments: { label: "ignored" } }),
    ]);
    const status = await server.callTool({ name: "auth.status" });

    expect(first.isError).not.toBe(true);
    expect(first.content).toEqual([
      {
        type: "text",
        text: `Ask the person to open ${VERIFY_URL} and approve with their own wallet. The code is ${USER_CODE}. Then call auth.status.`,
      },
    ]);
    expect(first.structuredContent).toMatchObject({
      wallet: "main",
      address: account.address,
      userCode: USER_CODE,
      verificationUriComplete: VERIFY_URL,
      expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
    });
    expect(second).toEqual(first);
    expect(status.structuredContent).toMatchObject({
      wallet: "main",
      address: account.address,
      linked: false,
      pending: {
        userCode: USER_CODE,
        verificationUriComplete: VERIFY_URL,
        expiresAt: expect.any(String),
      },
    });
    expect(startDeviceLink).toHaveBeenCalledTimes(1);
    const startArgs = startDeviceLink.mock.calls[0]![0];
    expect(startArgs).toMatchObject({
      apiBase: API_BASE,
      label: "main",
      scopes: [...DEFAULT_AGENT_SCOPES, "tasks:read", "tasks:write"],
    });
    expect(startArgs.account.address).toBe(account.address);
    expect(startArgs.fetchImpl).toBe(fetchImpl);
    expect(startArgs.scopes).not.toContain("call.publish");
    expect(pollDeviceLink).toHaveBeenCalledTimes(1);

    const serialized = JSON.stringify([first, second, status]);
    for (const secret of [DEVICE_CODE, ACCESS_TOKEN, REFRESH_TOKEN, ROUTER_KEY]) {
      expect(serialized).not.toContain(secret);
    }
    const tools = await server.listTools();
    for (const field of FORBIDDEN_RESULT_FIELDS) {
      expect(schemaPropertyNames(tools.tools)).not.toContain(field);
    }
    const link = tools.tools.find((tool) => tool.name === "auth.link");
    expect(
      (link?.inputSchema as { properties?: Record<string, unknown> }).properties,
    ).toHaveProperty("account");

    pending.resolve(linkResult());
    await vi.waitFor(async () => {
      const completed = await server.callTool({ name: "auth.status" });
      expect(completed).toMatchObject({ structuredContent: { linked: true } });
      expect(completed.structuredContent).not.toHaveProperty("pending");
    });
    await server.close();
  });

  it("links the account named by the argument, not the session account", async () => {
    const pending = deferred<LinkResult>();
    const startDeviceLink = vi.fn<StartDeviceLink>(async () => deviceStart());
    const { server, store } = await authServer({
      startDeviceLink,
      pollDeviceLink: vi.fn<PollDeviceLink>(async () => await pending.promise),
    });
    const work = await store.unlock("work", "");

    const linked = await server.callTool({
      name: "auth.link",
      arguments: { account: "work" },
    });

    expect(linked.structuredContent).toMatchObject({ wallet: "work", address: work.address });
    expect(startDeviceLink).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({ address: work.address }),
        label: "work",
      }),
    );

    pending.resolve(linkResult());
    await vi.waitFor(async () => {
      const completed = await server.callTool({
        name: "auth.status",
        arguments: { wallet: "work" },
      });
      expect(completed).toMatchObject({
        structuredContent: { wallet: "work", linked: true },
      });
      expect(completed.structuredContent).not.toHaveProperty("pending");
    });
    await expect(
      server.callTool({ name: "auth.status", arguments: { wallet: "main" } }),
    ).resolves.toMatchObject({ structuredContent: { wallet: "main", linked: false } });
    await server.close();
  });

  it("stores a completed link and reports owner, scopes and Router-key presence", async () => {
    const secrets = secretStoreStub();
    const { server, account, store } = await authServer({
      secretStore: secrets,
      startDeviceLink: vi.fn<StartDeviceLink>(async () => deviceStart()),
      pollDeviceLink: vi.fn<PollDeviceLink>(async () => linkResult()),
    });

    await server.callTool({ name: "auth.link", arguments: { label: "researcher" } });
    await vi.waitFor(() => expect(store.entry("main")?.link).toBeDefined());
    await vi.waitFor(async () => {
      const completed = await server.callTool({ name: "auth.status" });
      expect(completed.structuredContent).not.toHaveProperty("pending");
    });
    secrets.get.mockClear();
    const status = await server.callTool({ name: "auth.status" });

    expect(status.isError).not.toBe(true);
    expect(status.structuredContent).toMatchObject({
      wallet: "main",
      address: account.address,
      linked: true,
      owner: OWNER,
      label: "researcher",
      scopes: [...DEFAULT_AGENT_SCOPES, "tasks:read", "tasks:write"],
      linkedAt: expect.any(String),
      router: true,
    });
    expect(status.structuredContent).not.toHaveProperty("pending");
    expect(JSON.stringify(status)).not.toContain(ROUTER_KEY);
    expect(secrets.get).not.toHaveBeenCalled();
    expect(secrets.has).toHaveBeenCalledWith(agentSecretAccounts("main").routerStake);
    await server.close();
  });

  it("fails before starting when no OS secret store is available", async () => {
    const startDeviceLink = vi.fn<StartDeviceLink>(async () => deviceStart());
    const { server } = await authServer({
      secretStore: secretStoreStub({}, false),
      startDeviceLink,
      pollDeviceLink: vi.fn<PollDeviceLink>(async () => linkResult()),
    });

    const result = await server.callTool({ name: "auth.link" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("cannot be stored safely");
    expect(startDeviceLink).not.toHaveBeenCalled();
    await server.close();
  });

  it("registers only label and account inputs and no secret-bearing output field", async () => {
    const { server } = await authServer();

    const tools = await server.listTools();
    const link = tools.tools.find((tool) => tool.name === "auth.link");
    const status = tools.tools.find((tool) => tool.name === "auth.status");
    const linkInput = link?.inputSchema as { properties?: Record<string, unknown> };

    expect(Object.keys(linkInput.properties ?? {})).toEqual(["label", "account"]);
    expect(linkInput.properties).not.toHaveProperty("scope");
    expect(link).toHaveProperty("outputSchema");
    expect(status).toBeDefined();
    expect(status).not.toHaveProperty("outputSchema");
    for (const schema of [link?.outputSchema, z.toJSONSchema(authStatusTool.outputSchema)]) {
      const fields = schemaPropertyNames(schema);
      for (const field of FORBIDDEN_RESULT_FIELDS) expect(fields).not.toContain(field);
    }
    await server.close();
  });
});

describe("auth.status", () => {
  it("reports an unlinked wallet without reading a secret", async () => {
    const secrets = secretStoreStub();
    const { server, account } = await authServer({ secretStore: secrets });

    const result = await server.callTool({ name: "auth.status", arguments: { wallet: "main" } });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      wallet: "main",
      address: account.address,
      linked: false,
    });
    expect(secrets.get).not.toHaveBeenCalled();
    expect(secrets.has).not.toHaveBeenCalled();
    await server.close();
  });

  it("reads secrets from its wallet store's home, not the process home", async () => {
    const home = await mkdtemp(join(tmpdir(), "vapi-mcp-auth-"));
    const processHome = await mkdtemp(join(tmpdir(), "vapi-mcp-auth-process-"));
    temporaryDirectories.push(home, processHome);
    const store = await WalletStore.open(home, { secrets: secretsFor(home) });
    const { account } = await store.create("main");
    await store.setLink("main", {
      apiBase: API_BASE,
      clientId: deviceStart().clientId,
      owner: OWNER,
      label: "cli-login",
      scopes: [...DEFAULT_AGENT_SCOPES],
      linkedAt: "2026-09-23T10:00:00.000Z",
    });
    const env = { [FILE_SECRET_STORE_PASSWORD_ENV]: "file store password for tests" };
    // Both homes keep their secrets in the encrypted file; only the store's home holds the key.
    for (const directory of [home, processHome]) {
      await writeFile(secretBackendPath(directory), JSON.stringify({ v: 1, backend: "file" }));
      await createFileSecretStore({ path: secretsFilePath(directory), env });
    }
    await fileSecretStore({ path: secretsFilePath(home), env }).set(
      agentSecretAccounts("main").routerStake,
      "router-key-test-value",
    );
    vi.stubEnv("VAPI_HOME", processHome);
    vi.stubEnv(FILE_SECRET_STORE_PASSWORD_ENV, env[FILE_SECRET_STORE_PASSWORD_ENV]);
    try {
      const server = createVapiServer({
        account,
        config: getDefaultConfig({}),
        store,
        wallet: "main",
        env: {},
        fetchImpl: vi.fn<typeof fetch>(),
      });
      const status = await server.callTool({ name: "auth.status", arguments: { wallet: "main" } });
      expect(status.structuredContent).toMatchObject({ linked: true, router: true });
      await server.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports a non-secret background failure after clearing the pending code", async () => {
    const pending = deferred<LinkResult>();
    const { server } = await authServer({
      startDeviceLink: vi.fn<StartDeviceLink>(async () => deviceStart()),
      pollDeviceLink: vi.fn<PollDeviceLink>(async () => await pending.promise),
    });
    await server.callTool({ name: "auth.link" });

    const handledRejection = pending.promise.catch(() => undefined);
    pending.reject(new Error("The owner did not approve the link."));
    await handledRejection;
    await vi.waitFor(async () => {
      const status = await server.callTool({ name: "auth.status" });
      expect(status.structuredContent).toMatchObject({
        linked: false,
        lastError: "The owner did not approve the link.",
      });
      expect(status.structuredContent).not.toHaveProperty("pending");
    });
    await server.close();
  });

  it("reloads link metadata changed by another process", async () => {
    const { server, store } = await authServer();
    const external = await WalletStore.open(store.home, { secrets: secretsFor(store.home) });
    const firstLink = {
      apiBase: API_BASE,
      clientId: deviceStart().clientId,
      owner: OWNER,
      label: "cli-login",
      scopes: [...DEFAULT_AGENT_SCOPES, "tasks:read", "tasks:write"],
      linkedAt: "2026-09-23T10:00:00.000Z",
    };

    await external.setLink("main", firstLink);
    expect(await server.callTool({ name: "auth.status" })).toMatchObject({
      structuredContent: { linked: true, owner: OWNER, label: "cli-login" },
    });

    await external.clearLink("main");
    expect(await server.callTool({ name: "auth.status" })).toMatchObject({
      structuredContent: { linked: false },
    });

    const relinkedOwner = "0x3333333333333333333333333333333333333333";
    await external.setLink("main", {
      ...firstLink,
      owner: relinkedOwner,
      label: "cli-relink",
      scopes: ["mcp:call"],
    });
    expect(await server.callTool({ name: "auth.status" })).toMatchObject({
      structuredContent: {
        linked: true,
        owner: relinkedOwner,
        label: "cli-relink",
        scopes: ["mcp:call"],
      },
    });
    await server.close();
  });
});

describe("auth.unlink", () => {
  const warning = "The link may still show in your vAPI account; remove it there.";

  it.each([
    [200, 503, false],
    [503, 200, false],
    [200, 200, true],
  ] as const)(
    "combines replacement DELETE %i and stored DELETE %i",
    async (fresh, old, confirmed) => {
      const replacement = linkResult();
      const { server, store, secretStore, fetchImpl } = await authServer({
        startDeviceLink: async () => deviceStart(),
        pollDeviceLink: async ({ stopSignal }) => {
          await new Promise<void>((resolve) =>
            stopSignal!.addEventListener("abort", () => resolve(), { once: true }),
          );
          return replacement;
        },
      });
      const previous = linkResult();
      previous.tokens.accessToken = "previous-access-credential";
      await saveAgentLink({
        secrets: secretStore,
        wallets: store,
        wallet: "main",
        label: "main",
        apiBase: API_BASE,
        start: deviceStart(),
        result: previous,
      });
      const observed: string[] = [];
      fetchImpl.mockImplementation(async (_input, init) => {
        const bearer = new Headers(init?.headers).get("authorization")!;
        observed.push(bearer);
        const status = bearer === `Bearer ${ACCESS_TOKEN}` ? fresh : old;
        return Response.json(
          { derivedStateCleanup: "complete", routerCleanup: "complete" },
          { status },
        );
      });
      await server.callTool({ name: "auth.link" });
      const result = await server.callTool({ name: "auth.unlink" });
      expect(observed).toEqual([`Bearer ${ACCESS_TOKEN}`, `Bearer ${previous.tokens.accessToken}`]);
      expect(result.structuredContent).toMatchObject({
        unlinked: true,
        revocationConfirmed: confirmed,
      });
      if (!confirmed) expect(result.content[0]?.text).toContain(warning);
      expect(JSON.stringify(result)).not.toContain(previous.tokens.accessToken);
      expect(await secretStore.has(agentSecretAccounts("main").tokens)).toBe(false);
      await server.close();
    },
  );

  it("does not treat revoking the old link as confirmation of a pending replacement", async () => {
    const { server, store, secretStore, fetchImpl } = await authServer({
      startDeviceLink: async () => deviceStart(),
    });
    await saveAgentLink({
      secrets: secretStore,
      wallets: store,
      wallet: "main",
      label: "main",
      apiBase: API_BASE,
      start: deviceStart(),
      result: linkResult(),
    });
    fetchImpl.mockResolvedValue(
      Response.json({ derivedStateCleanup: "complete", routerCleanup: "complete" }),
    );
    await server.callTool({ name: "auth.link" });
    const result = await server.callTool({ name: "auth.unlink" });
    expect(result.structuredContent).toMatchObject({
      wallet: "main",
      unlinked: true,
      revocationConfirmed: false,
    });
    expect(result.content[0]?.text).toContain(warning);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(await secretStore.has(agentSecretAccounts("main").tokens)).toBe(false);
    const status = await server.callTool({ name: "auth.status" });
    expect(status.structuredContent).not.toHaveProperty("pending");
    await server.close();
  });

  it("allows auth.link during a repeat accounts.add for an existing wallet", async () => {
    const reading = deferred<undefined>();
    const release = deferred<undefined>();
    const { server, store } = await authServer({
      startDeviceLink: async () => deviceStart(),
    });
    const read = store.readAddress.bind(store);
    vi.spyOn(store, "readAddress").mockImplementationOnce(async (name) => {
      reading.resolve(undefined);
      await release.promise;
      return await read(name);
    });
    const repeat = server.callTool({ name: "accounts.add", arguments: { name: "work" } });
    await reading.promise;
    try {
      const link = await server.callTool({ name: "auth.link", arguments: { account: "work" } });
      expect(link.structuredContent).toMatchObject({ wallet: "work", userCode: USER_CODE });
    } finally {
      release.resolve(undefined);
      await repeat;
      await server.callTool({ name: "auth.unlink", arguments: { wallet: "work" } });
      await server.close();
    }
  });

  it("rejects an unknown account selector before unlinking either wallet", async () => {
    const { server, store, fetchImpl, secretStore } = await authServer();
    for (const wallet of ["main", "work"]) {
      await saveAgentLink({
        secrets: secretStore,
        wallets: store,
        wallet,
        label: wallet,
        apiBase: API_BASE,
        start: deviceStart(),
        result: linkResult(),
      });
    }

    const result = await server.callTool({ name: "auth.unlink", arguments: { account: "work" } });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("account");
    expect(fetchImpl).not.toHaveBeenCalled();
    await store.reload();
    for (const wallet of ["main", "work"]) {
      expect(store.entry(wallet)?.link?.label).toBe(wallet);
      expect(await secretStore.has(agentSecretAccounts(wallet).tokens)).toBe(true);
    }
    await server.close();
  });

  it.each([false, true])(
    "removes only the selected link and its secrets with revoked=%s",
    async (revoked) => {
      const { server, store, fetchImpl, secretStore } = await authServer();
      const scope = [...DEFAULT_AGENT_SCOPES];
      for (const wallet of ["main", "work"]) {
        await saveAgentLink({
          secrets: secretStore,
          wallets: store,
          wallet,
          label: wallet,
          apiBase: API_BASE,
          start: deviceStart(),
          result: linkResult(),
        });
      }
      fetchImpl.mockImplementation(async (input) => {
        if (String(input) === `${API_BASE}api/agents/self`) {
          return revoked
            ? Response.json({ error: "unauthorized" }, { status: 401 })
            : Response.json({
                autoApprovedLinks: [],
                auditRecorded: true,
                derivedStateCleanup: "complete",
                routerCleanup: "complete",
              });
        }
        expect(String(input)).toBe(`${API_BASE}oauth/token`);
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      });

      const address = await store.readAddress("work");
      const result = await server.callTool({ name: "auth.unlink", arguments: { wallet: "work" } });
      expect(fetchImpl).toHaveBeenNthCalledWith(
        1,
        `${API_BASE}api/agents/self`,
        expect.objectContaining({ method: "DELETE" }),
      );
      expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
        `Bearer ${ACCESS_TOKEN}`,
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        wallet: "work",
        address,
        linked: false,
        unlinked: true,
        revocationConfirmed: !revoked,
      });
      expect(result.content).toEqual([
        {
          type: "text",
          text: revoked ? `Removed local credentials for work. ${warning}` : "Unlinked work.",
        },
      ]);
      if (!revoked) expect(fetchImpl).toHaveBeenCalledOnce();
      await store.reload();
      expect(store.entry("work")?.link).toBeUndefined();
      expect(store.entry("main")?.link?.scopes).toEqual(expect.arrayContaining(scope));
      for (const key of Object.values(agentSecretAccounts("work")))
        expect(await secretStore.has(key)).toBe(false);
      expect(await secretStore.has(agentSecretAccounts("main").tokens)).toBe(true);

      fetchImpl.mockClear();
      const again = await server.callTool({ name: "auth.unlink", arguments: { wallet: "work" } });
      expect(again.structuredContent).toEqual({
        wallet: "work",
        address,
        linked: false,
        unlinked: true,
        revocationConfirmed: false,
      });
      expect(again.content[0]?.text).toContain(warning);
      expect(fetchImpl).not.toHaveBeenCalled();
      await server.close();
    },
  );

  it.each(["auth.link", "accounts.add"])(
    "waits for an in-flight %s write and reports a failed DELETE",
    async (tool) => {
      const saving = deferred<undefined>();
      const finishSave = deferred<undefined>();
      const cancelled = deferred<undefined>();
      const overrides: AgentLinkOverrides = {
        startDeviceLink: async () => deviceStart(),
        pollDeviceLink: async ({ stopSignal }) => {
          stopSignal?.addEventListener("abort", () => cancelled.resolve(undefined), { once: true });
          return linkResult();
        },
        saveAgentLink: async (args) => {
          saving.resolve(undefined);
          await finishSave.promise;
          return await saveAgentLink(args);
        },
      };
      const { server, store, secretStore, fetchImpl } = await authServer({
        ...overrides,
        accounts: overrides,
      });
      const wallet = tool === "auth.link" ? "main" : "research";
      fetchImpl.mockResolvedValue(Response.json({ error: ACCESS_TOKEN }, { status: 503 }));
      await server.callTool({
        name: tool,
        arguments: tool === "auth.link" ? {} : { name: wallet },
      });
      await saving.promise;
      const removal = server.callTool({ name: "auth.unlink", arguments: { wallet } });
      await cancelled.promise;
      expect(fetchImpl).not.toHaveBeenCalled();
      finishSave.resolve(undefined);

      const result = await removal;
      expect(result.structuredContent).toMatchObject({
        wallet,
        linked: false,
        unlinked: true,
        revocationConfirmed: false,
      });
      expect(result.content[0]?.text).toContain(warning);
      expect(JSON.stringify(result)).not.toContain(ACCESS_TOKEN);
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        `${API_BASE}api/agents/self`,
        expect.objectContaining({ method: "DELETE" }),
      );
      await store.reload();
      expect(store.entry(wallet)?.link).toBeUndefined();
      expect(await secretStore.has(agentSecretAccounts(wallet).tokens)).toBe(false);
      await server.close();
    },
  );

  it.each([
    ["auth.link", "issued"],
    ["accounts.add", "issued"],
    ["accounts.add", "pending"],
    ["auth.link", "pending"],
    ["auth.link", "truncated"],
    ["accounts.add", "truncated"],
    ["accounts.add", "revocation refused"],
    ["auth.link", "revocation refused"],
  ] as const)("settles an in-flight %s exchange during unlink when %s", async (tool, outcome) => {
    const exchange = deferred<Response>();
    const requestStarted = deferred<AbortSignal>();
    const poll = vi.fn<PollDeviceLink>(
      async (args) => await pollDeviceLink({ ...args, immediate: true }),
    );
    const save = vi.fn(saveAgentLink);
    const start = async () => deviceStart();
    const { server, store, secretStore, fetchImpl } = await authServer({
      startDeviceLink: start,
      pollDeviceLink: poll,
      saveAgentLink: save,
      accounts: { startDeviceLink: start, pollDeviceLink: poll, saveAgentLink: save },
    });
    fetchImpl.mockImplementation(async (input, init) => {
      if (String(input) === `${API_BASE}oauth/token`) {
        requestStarted.resolve(init!.signal!);
        return await exchange.promise;
      }
      expect(String(input)).toBe(`${API_BASE}api/agents/self`);
      expect(init?.method).toBe("DELETE");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
      return outcome === "revocation refused"
        ? Response.json({ error: "forbidden" }, { status: 403 })
        : Response.json({ derivedStateCleanup: "complete", routerCleanup: "complete" });
    });

    const wallet = tool === "auth.link" ? "main" : "research";
    const started = await server.callTool({
      name: tool,
      arguments: tool === "auth.link" ? { account: wallet } : { name: wallet },
    });
    expect(started.isError).not.toBe(true);
    const requestSignal = await requestStarted.promise;
    const polling = poll.mock.calls[0]![0];
    const stopSignal = polling.stopSignal ?? polling.signal;
    const removal = server.callTool({ name: "auth.unlink", arguments: { wallet } });
    try {
      await vi.waitFor(() => expect(stopSignal?.aborted).toBe(true));
      expect(requestSignal.aborted).toBe(false);
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      exchange.resolve(
        outcome === "truncated"
          ? new Response('{"access_token":"')
          : outcome === "pending"
            ? Response.json({ error: "authorization_pending" }, { status: 400 })
            : Response.json({
                access_token: ACCESS_TOKEN,
                refresh_token: REFRESH_TOKEN,
                expires_in: 3600,
                scope: "mcp:call",
                owner_wallet: OWNER,
              }),
      );
      await removal;
    }

    const result = await removal;
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      wallet,
      linked: false,
      unlinked: true,
      revocationConfirmed: outcome === "issued",
    });
    if (outcome !== "issued") expect(result.content[0]?.text).toContain(warning);
    for (const secret of [DEVICE_CODE, ACCESS_TOKEN, REFRESH_TOKEN, ROUTER_KEY]) {
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    const again = await server.callTool({ name: "auth.unlink", arguments: { wallet } });
    expect(again.structuredContent).toMatchObject({ revocationConfirmed: false });
    expect(fetchImpl.mock.calls.map(([input, init]) => [String(input), init?.method])).toEqual([
      [`${API_BASE}oauth/token`, "POST"],
      ...(outcome === "pending" || outcome === "truncated"
        ? []
        : [[`${API_BASE}api/agents/self`, "DELETE"]]),
    ]);
    expect(save).not.toHaveBeenCalled();
    await store.reload();
    expect(store.entry(wallet)?.link).toBeUndefined();
    expect(await secretStore.has(agentSecretAccounts(wallet).tokens)).toBe(false);
    await server.close();
  });
});

const FORBIDDEN_RESULT_FIELDS = [
  "deviceCode",
  "device_code",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "routerKey",
  "router_key",
  "privateKey",
  "secretKey",
  "passphrase",
];

async function authServer(
  overrides: {
    secretStore?: SecretStore;
    apiBase?: string;
    startDeviceLink?: NonNullable<VapiServerOptions["agentLink"]>["startDeviceLink"];
    pollDeviceLink?: NonNullable<VapiServerOptions["agentLink"]>["pollDeviceLink"];
    saveAgentLink?: typeof saveAgentLink;
    accounts?: VapiServerOptions["accounts"];
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "vapi-mcp-auth-"));
  temporaryDirectories.push(home);
  const vaultSecrets = secretsFor(home);
  const store = await WalletStore.open(home, { secrets: vaultSecrets });
  const created = await store.create("main");
  await store.create("work");
  const account = created.account;
  const secretStore = overrides.secretStore ?? vaultSecrets;
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    throw new Error("The auth test injected device-link functions make no network call.");
  });
  const server = createVapiServer({
    account,
    config: getDefaultConfig({}),
    store,
    wallet: "main",
    env: {},
    secretStore,
    fetchImpl,
    ...(overrides.accounts === undefined ? {} : { accounts: overrides.accounts }),
    agentLink: {
      ...(overrides.apiBase ? { apiBase: overrides.apiBase } : {}),
      ...(overrides.startDeviceLink ? { startDeviceLink: overrides.startDeviceLink } : {}),
      ...(overrides.pollDeviceLink ? { pollDeviceLink: overrides.pollDeviceLink } : {}),
      ...(overrides.saveAgentLink ? { saveAgentLink: overrides.saveAgentLink } : {}),
    },
  });
  return { server, account, store, secretStore, fetchImpl };
}

function secretsFor(home: string): ReturnType<typeof secretStoreStub> {
  const existing = secretStores.get(home);
  if (existing !== undefined) return existing;
  const created = secretStoreStub();
  secretStores.set(home, created);
  return created;
}

function deviceStart(): DeviceLinkStart {
  return {
    clientId: "agent_0x1111111111111111111111111111111111111111",
    deviceCode: DEVICE_CODE,
    userCode: USER_CODE,
    verificationUri: `${API_BASE}link`,
    verificationUriComplete: VERIFY_URL,
    expiresIn: 600,
    interval: 5,
    autoApproved: false,
  };
}

function linkResult(): LinkResult {
  return {
    owner: OWNER,
    tokens: {
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
      expiresAt: Date.now() + 3_600_000,
      scopes: [...DEFAULT_AGENT_SCOPES, "tasks:read", "tasks:write"],
    },
    routerKey: ROUTER_KEY,
    routerBaseUrl: "https://router.vapinetwork.ai",
  };
}

function secretStoreStub(
  entries: Record<string, string> = {},
  available = true,
): SecretStore & {
  get: ReturnType<typeof vi.fn<SecretStore["get"]>>;
  has: ReturnType<typeof vi.fn<SecretStore["has"]>>;
} {
  return {
    available,
    platform: available ? "darwin" : "win32",
    description: available ? "the macOS Keychain" : "no OS secret store",
    get: vi.fn(async (name) => entries[name]),
    has: vi.fn(async (name) => entries[name] !== undefined),
    set: vi.fn(async (name, value) => {
      entries[name] = value;
    }),
    remove: vi.fn(async (name) => {
      if (entries[name] === undefined) return false;
      delete entries[name];
      return true;
    }),
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Every property name a JSON Schema declares, at any depth. */
function schemaPropertyNames(schema: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) {
    for (const item of schema) schemaPropertyNames(item, found);
    return found;
  }
  if (typeof schema !== "object" || schema === null) return found;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && typeof value === "object" && value !== null) {
      for (const name of Object.keys(value)) found.add(name);
    }
    schemaPropertyNames(value, found);
  }
  return found;
}
