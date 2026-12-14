import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createSiweMessage } from "viem/siwe";

import { createPublicFetch, type SecretStore, WalletStore } from "@vapi-network/core";
import {
  AGENT_LINK_STATEMENT,
  AgentLinkError,
  agentSecretAccounts,
  type DeviceLinkStart,
  type LinkResult,
  type pollDeviceLink,
  type startDeviceLink,
} from "@vapi-network/core/agent-link";

import { runCli, type CliDependencies, type CliIo } from "../../cli.js";

import { runLoginFlow } from "./login.js";

// A pass-through spy: tests read the options a command gives the address guard.
vi.mock("@vapi-network/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vapi-network/core")>();
  return { ...actual, createPublicFetch: vi.fn(actual.createPublicFetch) };
});

const PASSPHRASE = "test-only-passphrase";
const ACCESS_TOKEN = "access-token-that-must-stay-secret";
const REFRESH_TOKEN = "refresh-token-that-must-stay-secret";
const ROUTER_KEY = "router-key-that-must-stay-secret";
const OWNER = "0x1111111111111111111111111111111111111111" as const;
const START: DeviceLinkStart = {
  clientId: "agent_0xresearcher",
  deviceCode: "device-code-that-must-stay-secret",
  userCode: "BCDF-GHJK",
  verificationUri: "https://api.vapinetwork.ai/link",
  verificationUriComplete: "https://api.vapinetwork.ai/link?code=BCDF-GHJK",
  expiresIn: 600,
  interval: 5,
  autoApproved: false,
};
const RESULT: LinkResult = {
  tokens: {
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    expiresAt: Date.now() + 60 * 60 * 1_000,
    scopes: ["mcp:call", "router.use"],
  },
  owner: OWNER,
  routerKey: ROUTER_KEY,
  routerBaseUrl: "https://router.vapinetwork.ai",
};

const originalHome = process.env.VAPI_HOME;
const originalPassword = process.env.VAPI_KEYSTORE_PASSWORD;
const homes: string[] = [];
let activeSecretStore: SecretStore | undefined;
let activeSecretEntries: Record<string, string> | undefined;

afterEach(async () => {
  restoreEnvironment("VAPI_HOME", originalHome);
  restoreEnvironment("VAPI_KEYSTORE_PASSWORD", originalPassword);
  activeSecretStore = undefined;
  activeSecretEntries = undefined;
  await Promise.all(homes.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("vapi login", () => {
  it.each([false, true])(
    "reports an invalid --label before fetching with JSON mode %s",
    async (json) => {
      await initializedHome();
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        Response.json({ error: "invalid_request" }, { status: 400 }),
      );
      const captured = captureIo();
      const message =
        "The agent link label must use lowercase letters, digits and hyphens, start with a letter or digit, and be at most 32 characters. Pass --label with a valid label.";
      const code = await runCli(
        [
          "login",
          "--account",
          "researcher",
          "--label",
          "release-smoke-0.19.0",
          ...(json ? ["--json"] : []),
        ],
        captured.io,
        { interactive: false, env: {}, secretStore: secretStoreStub(), fetchImpl },
      );

      expect(code).toBe(1);
      if (json) {
        expect(captured.stderr).toEqual([]);
        expect(JSON.parse(captured.stdout[0]!)).toEqual({ error: message, exitCode: 1 });
      } else {
        expect(captured.stdout).toEqual([]);
        expect(captured.stderr).toEqual([message]);
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("does not treat invalid labels as an unavailable linking service during setup", async () => {
    await initializedHome();
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      runLoginFlow(
        ["--account", "researcher", "--label", "release-smoke-0.19.0"],
        false,
        captureIo().io,
        { interactive: false, env: {}, secretStore: secretStoreStub(), fetchImpl },
        { allowUnavailableService: true },
      ),
    ).rejects.toMatchObject({ code: "invalid_label" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends no request when the agent credential lock directory cannot be created", async () => {
    const home = await initializedHome();
    const blocker = join(home, "not-a-directory");
    await writeFile(blocker, "");
    const start = vi.fn<typeof startDeviceLink>(async () => START);
    const fetchImpl = vi.fn<typeof fetch>();

    await expect(
      runLoginFlow(["--wallet", "researcher"], false, captureIo().io, {
        interactive: false,
        env: {},
        secretStore: { ...secretStoreStub(), lockDirectory: join(blocker, "locks") },
        agentLink: { startDeviceLink: start, pollDeviceLink: async () => RESULT },
        fetchImpl,
      }),
    ).rejects.toThrow("The agent credential lock directory could not be created.");
    expect(start).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("links a wallet, opens the approval page for a person, and requests default scopes", async () => {
    await initializedHome();
    const entries: Record<string, string> = {};
    const secretStore = secretStoreStub(entries);
    const start = vi.fn<typeof startDeviceLink>(async () => START);
    const poll = vi.fn<typeof pollDeviceLink>(async () => RESULT);
    const openUrl = vi.fn(() => true);
    const captured = captureIo();

    expect(
      await runCli(["login", "--wallet", "researcher"], captured.io, {
        interactive: true,
        env: {},
        secretStore,
        agentLink: { startDeviceLink: start, pollDeviceLink: poll },
        openUrl,
      }),
    ).toBe(0);

    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]![0]).toMatchObject({
      apiBase: "https://api.vapinetwork.ai/",
      label: "researcher",
      scopes: ["mcp:call", "router.use", "tasks:read", "tasks:write"],
    });
    expect(start.mock.calls[0]![0]).not.toHaveProperty("routerAllowanceUsd");
    expect(openUrl).toHaveBeenCalledWith(START.verificationUriComplete);
    const text = allOutput(captured);
    expect(text).toContain("Link this agent to your vAPI account");
    expect(text).toContain("Agent wallet  researcher");
    expect(text).toContain("Code          BCDF-GHJK");
    expect(text).toContain(`Linked researcher to 0x1111…1111.`);
    expect(text).toContain("Router key stored in the macOS Keychain.");
    expectNoSecrets(text);
    expect(entries[agentSecretAccounts("researcher").tokens]).toContain(ACCESS_TOKEN);
    expect(entries[agentSecretAccounts("researcher").routerStake]).toBe(ROUTER_KEY);
  });

  it("keeps JSON clean, requests publish permission only with --publish, and prints no secret", async () => {
    await initializedHome();
    const start = vi.fn<typeof startDeviceLink>(async () => START);
    const poll = vi.fn<typeof pollDeviceLink>(async () => ({
      ...RESULT,
      tokens: { ...RESULT.tokens, scopes: [...RESULT.tokens.scopes, "call.publish"] },
    }));
    const captured = captureIo();

    expect(
      await runCli(
        ["login", "--wallet", "researcher", "--label", "publisher", "--publish", "--json"],
        captured.io,
        {
          interactive: true,
          env: {},
          secretStore: secretStoreStub(),
          agentLink: { startDeviceLink: start, pollDeviceLink: poll },
          openUrl: vi.fn(() => true),
        },
      ),
    ).toBe(0);

    expect(start.mock.calls[0]![0]).toMatchObject({
      label: "publisher",
      scopes: ["mcp:call", "router.use", "tasks:read", "tasks:write", "call.publish"],
    });
    expect(captured.stdout).toHaveLength(1);
    expect(JSON.parse(captured.stdout[0]!)).toEqual({
      wallet: "researcher",
      agentWallet: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/u),
      owner: OWNER,
      scopes: ["mcp:call", "router.use", "call.publish"],
      router: true,
    });
    expect(captured.stderr.join("\n")).toContain("Link this agent to your vAPI account");
    expectNoSecrets(allOutput(captured));
  });

  it("links immediately on a trusted device without printing or opening the approval page", async () => {
    const home = await initializedHome();
    const start = vi.fn<typeof startDeviceLink>(async () => ({
      ...START,
      autoApproved: true,
    }));
    const poll = vi.fn<typeof pollDeviceLink>(async () => RESULT);
    const openUrl = vi.fn(() => true);
    const captured = captureIo();

    expect(
      await runCli(["login", "--account", "researcher"], captured.io, {
        ...linkDependencies(),
        interactive: true,
        hostname: () => "Trusted Mac",
        agentLink: { startDeviceLink: start, pollDeviceLink: poll },
        openUrl,
      }),
    ).toBe(0);

    expect(captured.stdout).toEqual([
      "Linked on this trusted device.",
      "Linked researcher to 0x1111…1111. Router key stored in the macOS Keychain.",
    ]);
    expect(captured.stderr).toEqual([]);
    expect(openUrl).not.toHaveBeenCalled();
    expect(poll.mock.calls[0]![0]).toMatchObject({ immediate: true });
    expect(allOutput(captured)).not.toContain(START.userCode);
    expect(allOutput(captured)).not.toContain(START.verificationUriComplete);
    expectNoSecrets(allOutput(captured));
    expect((await WalletStore.open(home)).entry("researcher")?.link?.owner).toBe(OWNER);
  });

  it("passes the hostname device, trust request, and an existing default account bearer", async () => {
    await initializedHome();
    expect(
      await runCli(["login", "--account", "main", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        hostname: () => "Zep's MacBook Pro.local",
      }),
    ).toBe(0);
    const start = vi.fn<typeof startDeviceLink>(async () => START);

    expect(
      await runCli(["login", "--account", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        hostname: () => "Changed Hostname",
        agentLink: { startDeviceLink: start, pollDeviceLink: async () => RESULT },
      }),
    ).toBe(0);

    expect(start.mock.calls[0]![0]).toMatchObject({
      device: "zep-s-macbook-pro-local",
      trustDevice: true,
      bearer: ACCESS_TOKEN,
    });
  });

  it("on a trusted device with a $2 daily cap requests a $2 Router allowance", async () => {
    const home = await initializedHome();
    expect(
      await runCli(["login", "--account", "main", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
      }),
    ).toBe(0);
    const store = await WalletStore.open(home, { secrets: currentSecretStore(), env: {} });
    await store.updateSpendCaps("researcher", (caps) => ({
      ...caps,
      perDayAtomic: "2000000",
    }));
    const start = vi.fn<typeof startDeviceLink>(async () => START);

    expect(
      await runCli(["login", "--account", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        agentLink: { startDeviceLink: start, pollDeviceLink: async () => RESULT },
      }),
    ).toBe(0);

    expect(start.mock.calls[0]![0]).toMatchObject({
      bearer: ACCESS_TOKEN,
      routerAllowanceUsd: 2,
    });
  });

  it("uses VAPI_DEVICE before the hostname and omits a bearer when no account is linked", async () => {
    await initializedHome();
    const start = vi.fn<typeof startDeviceLink>(async () => START);

    expect(
      await runCli(["login", "--account", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        env: { VAPI_DEVICE: "Lab Workstation" },
        hostname: () => "Ignored Hostname",
        agentLink: { startDeviceLink: start, pollDeviceLink: async () => RESULT },
      }),
    ).toBe(0);

    expect(start.mock.calls[0]![0]).toMatchObject({
      device: "lab-workstation",
      trustDevice: true,
    });
    expect(start.mock.calls[0]![0]).not.toHaveProperty("bearer");
  });

  it("vapi login without a linked account or flag sends the 0.6.0 request body", async () => {
    const home = await initializedHome();
    const now = new Date("2026-09-29T12:00:00.000Z");
    const nonce = "n".repeat(108);
    const authorizationBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/api/auth/siwe-nonce") {
        return Response.json({ nonce });
      }
      if (url.pathname === "/oauth/device_authorization") {
        authorizationBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          device_code: START.deviceCode,
          user_code: START.userCode,
          client_id: START.clientId,
          verification_uri: START.verificationUri,
          verification_uri_complete: START.verificationUriComplete,
          expires_in: START.expiresIn,
          interval: START.interval,
        });
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });

    expect(
      await runCli(["login", "--account", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        fetchImpl,
        hostname: () => "Test Workstation",
        now: () => now,
        agentLink: { pollDeviceLink: async () => RESULT },
      }),
    ).toBe(0);

    const store = await WalletStore.open(home, { secrets: currentSecretStore(), env: {} });
    const account = await store.unlock("researcher", "");
    const message = createSiweMessage({
      domain: "api.vapinetwork.ai",
      address: account.address,
      statement: AGENT_LINK_STATEMENT,
      uri: "https://api.vapinetwork.ai",
      version: "1",
      chainId: 8453,
      nonce,
      issuedAt: now,
    });
    const signature = await account.signMessage({ message });
    expect(authorizationBodies).toHaveLength(1);
    const { device, trust_device: trustDevice, ...legacyBody } = authorizationBodies[0]!;
    expect({ device, trustDevice }).toEqual({
      device: "test-workstation",
      trustDevice: true,
    });
    expect(legacyBody).toEqual({
      agent_message: message,
      agent_signature: signature,
      label: "researcher",
      scope: "mcp:call router.use tasks:read tasks:write",
    });
    expect(legacyBody).not.toHaveProperty("router_allowance_usd");
  });

  it("keeps trusted-device JSON output to one document with the existing keys", async () => {
    await initializedHome();
    const captured = captureIo();

    expect(
      await runCli(["login", "--account", "researcher", "--json"], captured.io, {
        ...linkDependencies(),
        interactive: true,
        agentLink: {
          startDeviceLink: async () => ({ ...START, autoApproved: true }),
          pollDeviceLink: async () => RESULT,
        },
        openUrl: vi.fn(() => true),
      }),
    ).toBe(0);

    expect(captured.stdout).toHaveLength(1);
    expect(JSON.parse(captured.stdout[0]!)).toEqual({
      wallet: "researcher",
      agentWallet: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/u),
      owner: OWNER,
      scopes: ["mcp:call", "router.use"],
      router: true,
    });
    expect(captured.stderr).toEqual(["Linked on this trusted device."]);
    expectNoSecrets(allOutput(captured));
  });

  it("does not open a browser for an agent marker or --no-browser", async () => {
    await initializedHome();
    const openUrl = vi.fn(() => true);
    const dependencies = linkDependencies({
      interactive: true,
      env: { CLAUDECODE: "1" },
      openUrl,
    });

    expect(await runCli(["login", "--wallet", "researcher"], captureIo().io, dependencies)).toBe(0);
    expect(openUrl).not.toHaveBeenCalled();

    expect(
      await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
        ...dependencies,
        env: {},
      }),
    ).toBe(0);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("reports a missing Router key without exposing the service error", async () => {
    await initializedHome();
    const captured = captureIo();
    const serviceError = "router-service-detail-that-must-not-be-printed";

    expect(
      await runCli(["login", "--wallet", "researcher", "--no-browser"], captured.io, {
        ...linkDependencies(),
        agentLink: {
          startDeviceLink: async () => START,
          pollDeviceLink: async () => ({
            ...RESULT,
            routerKey: undefined,
            routerBaseUrl: undefined,
            routerKeyError: serviceError,
          }),
        },
      }),
    ).toBe(0);

    const text = allOutput(captured);
    expect(text).toContain(
      "vAPI Router is not available right now; run vapi router key --rotate later.",
    );
    expect(text).not.toContain(serviceError);
    expectNoSecrets(text);
  });

  it.each([
    ["access_denied", "The owner denied the agent link."],
    ["expired_token", "The agent link request expired. Run vapi login again."],
  ] as const)("reports %s without leaking credentials", async (code, message) => {
    await initializedHome();
    const captured = captureIo();
    const poll = vi.fn<typeof pollDeviceLink>(async () => {
      throw new AgentLinkError(code, message);
    });

    expect(
      await runCli(["login", "--wallet", "researcher", "--json"], captured.io, {
        ...linkDependencies(),
        agentLink: { startDeviceLink: async () => START, pollDeviceLink: poll },
      }),
    ).toBe(1);
    expect(JSON.parse(captured.stdout[0]!)).toEqual({ error: message, exitCode: 1 });
    expectNoSecrets(allOutput(captured));
  });
});

describe("vapi whoami and logout", () => {
  it("reports local removal when the console rejects logout and refresh", async () => {
    await initializedHome();
    const entries: Record<string, string> = {};
    const store = secretStoreStub(entries);
    expect(
      await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        secretStore: store,
      }),
    ).toBe(0);
    const captured = captureIo();
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/api/agents/self") return new Response(null, { status: 401 });
      if (url.pathname === "/oauth/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
    });

    expect(
      await runCli(["logout", "--wallet", "researcher"], captured.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);
    expect(captured.stdout).toEqual([
      "Removed local credentials for researcher. The link may still show in your vAPI account; remove it there.",
    ]);
    expect(captured.stderr).toEqual([
      "--wallet is now --account; --wallet keeps working for one release.",
    ]);
    expect(entries[agentSecretAccounts("researcher").tokens]).toBeUndefined();
    expectNoSecrets(allOutput(captured));
  });

  it("reports an unlinked wallet and its identity without unlocking it", async () => {
    await initializedHome();
    delete process.env.VAPI_KEYSTORE_PASSWORD;
    const captured = captureIo();
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith("/api/call/identity/")) {
        return Response.json({
          wallet: url.pathname.split("/").at(-1),
          chain: "eip155:8453",
          identity: {
            erc8004Id: "42",
            agentCount: 1,
            registry: "0xregistry",
          },
        });
      }
      throw new Error(`Unexpected test URL ${url.pathname}`);
    });

    expect(
      await runCli(["whoami", "--wallet", "researcher"], captured.io, {
        interactive: false,
        env: {},
        secretStore: secretStoreStub(),
        fetchImpl,
      }),
    ).toBe(0);
    const text = captured.stdout.join("\n");
    expect(text).toContain("Not linked. Run vapi login.");
    expect(text).toContain("On-chain identity: ERC-8004 agent #42 (Base)");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expectNoSecrets(allOutput(captured));
  });

  it("shows linked identity, Router key presence, and an active status", async () => {
    await initializedHome();
    const entries: Record<string, string> = {};
    const store = secretStoreStub(entries);
    expect(
      await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        secretStore: store,
      }),
    ).toBe(0);
    delete process.env.VAPI_KEYSTORE_PASSWORD;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith("/api/call/identity/")) {
        return Response.json({
          wallet: url.pathname.split("/").at(-1),
          chain: "eip155:8453",
          identity: {
            erc8004Id: "42",
            agentCount: 1,
            registry: "0xregistry",
            reputation: { score: 4.5, count: 3 },
          },
        });
      }
      return new Response(null, { status: 200 });
    });
    const captured = captureIo();

    expect(
      await runCli(["whoami", "--wallet", "researcher"], captured.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);

    const text = captured.stdout.join("\n");
    expect(text).toContain(`Owner: ${OWNER}`);
    expect(text).toContain("Label: researcher");
    expect(text).toContain("Permissions: mcp:call router.use");
    expect(text).toContain("Router key: stored");
    expect(text).toContain("Status: active");
    expect(text).toContain("On-chain identity: ERC-8004 agent #42 (Base)");
    expect(text).toContain("Reputation: 4.5 (3 reviews)");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://api.vapinetwork.ai/api/agents/self");
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("GET");
    expectNoSecrets(allOutput(captured));

    const json = captureIo();
    expect(
      await runCli(["whoami", "--wallet", "researcher", "--json"], json.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);
    expect(JSON.parse(json.stdout[0]!)).toMatchObject({
      wallet: "researcher",
      address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/u),
      linked: true,
      owner: OWNER,
      label: "researcher",
      scopes: ["mcp:call", "router.use"],
      linkedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
      routerKey: "stored",
      status: "active",
      identity: {
        erc8004Id: "42",
        agentCount: 1,
        registry: "0xregistry",
        reputation: { score: 4.5, count: 3 },
      },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl.mock.calls[2]?.[0]).toBe("https://api.vapinetwork.ai/api/agents/self");
    expect(fetchImpl.mock.calls[2]?.[1]?.method).toBe("GET");
    expectNoSecrets(allOutput(json));
  });

  it("reports a revoked status after the console rejects the refresh grant", async () => {
    await initializedHome();
    const entries: Record<string, string> = {};
    const store = secretStoreStub(entries);
    expect(
      await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        secretStore: store,
      }),
    ).toBe(0);
    delete process.env.VAPI_KEYSTORE_PASSWORD;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/api/agents/self") return new Response(null, { status: 401 });
      if (url.pathname === "/oauth/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      throw new Error("unexpected test request");
    });
    const captured = captureIo();

    expect(
      await runCli(["whoami", "--wallet", "researcher"], captured.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);

    expect(captured.stdout.join("\n")).toContain(
      "Status: revoked or expired on the server. Run vapi login to link again.",
    );
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://api.vapinetwork.ai/api/agents/self");
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("GET");
    expectNoSecrets(allOutput(captured));

    const json = captureIo();
    expect(
      await runCli(["whoami", "--wallet", "researcher", "--json"], json.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);
    expect(JSON.parse(json.stdout[0]!)).toMatchObject({ status: "revoked" });
    // The first run kept vAPI's invalid_grant locally, so the second sends nothing with the dead link.
    expect(
      fetchImpl.mock.calls.filter(
        ([input]) => String(input) === "https://api.vapinetwork.ai/api/agents/self",
      ),
    ).toHaveLength(1);
    expect(
      fetchImpl.mock.calls.filter(
        ([input]) => String(input) === "https://api.vapinetwork.ai/oauth/token",
      ),
    ).toHaveLength(1);
    expectNoSecrets(allOutput(json));
  });

  it("reports an unknown status when the console does not support the endpoint", async () => {
    await initializedHome();
    const entries: Record<string, string> = {};
    const store = secretStoreStub(entries);
    expect(
      await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        secretStore: store,
      }),
    ).toBe(0);
    delete process.env.VAPI_KEYSTORE_PASSWORD;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));
    const captured = captureIo();

    expect(
      await runCli(["whoami", "--wallet", "researcher"], captured.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);
    expect(captured.stdout.join("\n")).toContain(
      "Status: not checked (this console does not support it yet)",
    );
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://api.vapinetwork.ai/api/agents/self");
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("GET");
    expectNoSecrets(allOutput(captured));

    const json = captureIo();
    expect(
      await runCli(["whoami", "--wallet", "researcher", "--json"], json.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);
    expect(JSON.parse(json.stdout[0]!)).toMatchObject({ status: "unknown" });
    expect(
      fetchImpl.mock.calls.filter(
        ([input]) => String(input) === "https://api.vapinetwork.ai/api/agents/self",
      ),
    ).toHaveLength(2);
    expectNoSecrets(allOutput(json));
  });

  it("prints not registered and carries a null identity in JSON", async () => {
    await initializedHome();
    const entries: Record<string, string> = {};
    const store = secretStoreStub(entries);
    expect(
      await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        secretStore: store,
      }),
    ).toBe(0);
    delete process.env.VAPI_KEYSTORE_PASSWORD;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith("/api/call/identity/")) {
        return Response.json({ wallet: "researcher", chain: "eip155:8453", identity: null });
      }
      return new Response(null, { status: 200 });
    });

    const captured = captureIo();
    expect(
      await runCli(["whoami", "--wallet", "researcher"], captured.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);
    expect(captured.stdout.join("\n")).toContain("On-chain identity: not registered");

    const json = captureIo();
    expect(
      await runCli(["whoami", "--wallet", "researcher", "--json"], json.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);
    expect(JSON.parse(json.stdout[0]!)).toMatchObject({ linked: true, identity: null });
    expectNoSecrets(allOutput(json));
  });

  it.each(["HTTP 400", "network failure"] as const)(
    "keeps whoami successful when identity lookup has a %s",
    async (failure) => {
      await initializedHome();
      const entries: Record<string, string> = {};
      const store = secretStoreStub(entries);
      expect(
        await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
          ...linkDependencies(),
          secretStore: store,
        }),
      ).toBe(0);
      delete process.env.VAPI_KEYSTORE_PASSWORD;
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.pathname.startsWith("/api/call/identity/")) {
          if (failure === "network failure") throw new TypeError("identity network failure");
          return new Response(null, { status: 400 });
        }
        return new Response(null, { status: 200 });
      });

      const captured = captureIo();
      expect(
        await runCli(["whoami", "--wallet", "researcher"], captured.io, {
          interactive: false,
          env: {},
          secretStore: store,
          fetchImpl,
        }),
      ).toBe(0);
      const text = captured.stdout.join("\n");
      expect(text).toContain("Status: active");
      expect(text).not.toContain("On-chain identity");

      const json = captureIo();
      expect(
        await runCli(["whoami", "--wallet", "researcher", "--json"], json.io, {
          interactive: false,
          env: {},
          secretStore: store,
          fetchImpl,
        }),
      ).toBe(0);
      expect(JSON.parse(json.stdout[0]!)).not.toHaveProperty("identity");
      expectNoSecrets(allOutput(json));
    },
  );

  it("reports an unknown status without exposing a network error", async () => {
    await initializedHome();
    const entries: Record<string, string> = {};
    const store = secretStoreStub(entries);
    expect(
      await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
        ...linkDependencies(),
        secretStore: store,
      }),
    ).toBe(0);
    delete process.env.VAPI_KEYSTORE_PASSWORD;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError("network detail with https://token:secret@example.test");
    });
    const captured = captureIo();

    expect(
      await runCli(["whoami", "--wallet", "researcher"], captured.io, {
        interactive: false,
        env: {},
        secretStore: store,
        fetchImpl,
      }),
    ).toBe(0);
    const text = allOutput(captured);
    expect(text).toContain("Status: could not check (network error)");
    expect(text).not.toContain("token:secret@example.test");
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://api.vapinetwork.ai/api/agents/self");
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("GET");
    expectNoSecrets(allOutput(captured));
  });

  it.each([200, 204, 503])(
    "removes local credentials and reports confirmation on HTTP %i",
    async (status) => {
      const home = await initializedHome();
      const entries: Record<string, string> = {};
      const store = secretStoreStub(entries);
      expect(
        await runCli(["login", "--wallet", "researcher", "--no-browser"], captureIo().io, {
          ...linkDependencies(),
          secretStore: store,
        }),
      ).toBe(0);
      const captured = captureIo();

      expect(
        await runCli(["logout", "--wallet", "researcher", "--json"], captured.io, {
          interactive: false,
          env: {},
          secretStore: store,
          fetchImpl: vi.fn<typeof fetch>(async () =>
            status === 200
              ? Response.json({ derivedStateCleanup: "complete", routerCleanup: "complete" })
              : new Response(null, { status }),
          ),
        }),
      ).toBe(0);

      expect(JSON.parse(captured.stdout[0]!)).toEqual({
        wallet: "researcher",
        unlinked: true,
        revocationConfirmed: status === 200,
      });
      expect((await WalletStore.open(home)).entry("researcher")?.link).toBeUndefined();
      const accounts = agentSecretAccounts("researcher");
      expect(entries[accounts.tokens]).toBeUndefined();
      expect(entries[accounts.routerStake]).toBeUndefined();
      expectNoSecrets(allOutput(captured));
    },
  );
});

describe("vapi login and logout with allowPrivateNetwork", () => {
  async function allowPrivateNetwork(home: string): Promise<void> {
    const path = join(home, "config.json");
    const config = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...config, allowPrivateNetwork: true }));
  }

  it("signs in through a transport built with the flag on", async () => {
    await allowPrivateNetwork(await initializedHome());
    const start = vi.fn<typeof startDeviceLink>(async () => START);
    const poll = vi.fn<typeof pollDeviceLink>(async () => RESULT);
    vi.mocked(createPublicFetch).mockClear();

    expect(
      await runCli(
        ["login", "--account", "researcher", "--no-browser"],
        captureIo().io,
        linkDependencies({ agentLink: { startDeviceLink: start, pollDeviceLink: poll } }),
      ),
    ).toBe(0);

    const spy = vi.mocked(createPublicFetch);
    expect(spy).toHaveBeenCalledWith({ allowPrivateNetwork: true });
    const transport =
      spy.mock.results[spy.mock.calls.findIndex(([options]) => options.allowPrivateNetwork)]!.value;
    expect(start.mock.calls[0]![0].fetchImpl).toBe(transport);
    expect(poll.mock.calls[0]![0].fetchImpl).toBe(transport);
  });

  it("signs out through a transport built with the flag on", async () => {
    const home = await initializedHome();
    await allowPrivateNetwork(home);
    expect(
      await runCli(
        ["login", "--account", "researcher", "--no-browser"],
        captureIo().io,
        linkDependencies(),
      ),
    ).toBe(0);
    const revoke = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    vi.mocked(createPublicFetch).mockClear();
    vi.mocked(createPublicFetch).mockImplementationOnce(() => revoke);

    expect(
      await runCli(["logout", "--account", "researcher", "--json"], captureIo().io, {
        interactive: false,
        env: {},
        secretStore: currentSecretStore(),
      }),
    ).toBe(0);

    expect(createPublicFetch).toHaveBeenCalledOnce();
    expect(createPublicFetch).toHaveBeenCalledWith({ allowPrivateNetwork: true });
    expect(revoke).toHaveBeenCalled();
    expect((await WalletStore.open(home)).entry("researcher")?.link).toBeUndefined();
  });
});

function linkDependencies(overrides: Partial<CliDependencies> = {}): CliDependencies {
  return {
    interactive: false,
    env: {},
    secretStore: currentSecretStore(),
    agentLink: {
      startDeviceLink: async () => START,
      pollDeviceLink: async () => RESULT,
    },
    openUrl: () => false,
    ...overrides,
  };
}

function secretStoreStub(entries?: Record<string, string>): SecretStore {
  if (activeSecretStore !== undefined && activeSecretEntries !== undefined) {
    if (entries !== undefined) {
      Object.assign(entries, activeSecretEntries);
      activeSecretEntries = entries;
    }
    return activeSecretStore;
  }
  activeSecretEntries = entries ?? {};
  activeSecretStore = {
    available: true,
    platform: "darwin",
    description: "the macOS Keychain",
    get: async (name) => activeSecretEntries![name],
    has: async (name) => activeSecretEntries![name] !== undefined,
    set: async (name, value) => {
      activeSecretEntries![name] = value;
    },
    remove: async (name) => {
      if (activeSecretEntries![name] === undefined) return false;
      delete activeSecretEntries![name];
      return true;
    },
  };
  return activeSecretStore;
}

function currentSecretStore(): SecretStore {
  if (activeSecretStore === undefined) throw new Error("Test home has no secret store.");
  return activeSecretStore;
}

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
    },
  };
}

function allOutput(captured: { stdout: string[]; stderr: string[] }): string {
  return [...captured.stdout, ...captured.stderr].join("\n");
}

function expectNoSecrets(text: string): void {
  for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, ROUTER_KEY, PASSPHRASE, START.deviceCode]) {
    expect(text).not.toContain(secret);
  }
}

async function initializedHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "vapi-login-"));
  homes.push(home);
  process.env.VAPI_HOME = home;
  process.env.VAPI_KEYSTORE_PASSWORD = PASSPHRASE;
  const secrets = secretStoreStub();
  expect(
    await runCli(["init", "--json"], captureIo().io, {
      interactive: false,
      env: {},
      fetchImpl: zeroBalanceRpc(),
      secretStore: secrets,
    }),
  ).toBe(0);
  expect(
    await runCli(["wallet", "create", "researcher", "--json"], captureIo().io, {
      interactive: false,
      env: {},
      secretStore: secrets,
    }),
  ).toBe(0);
  return home;
}

function zeroBalanceRpc() {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as { id: number; method: string };
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: request.method === "eth_call" ? `0x${"0".repeat(64)}` : "0x0",
    });
  });
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
