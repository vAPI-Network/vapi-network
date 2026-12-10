import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { WalletStore, getDefaultConfig, protectVault, readAuditLog } from "@vapi-network/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";

import { createVapiServer } from "../../server.js";
import {
  ACCESS_TOKEN,
  API_BASE,
  DEVICE_CODE,
  FALLBACK_KEY,
  FakeLinkApi,
  NOW,
  OTHER_BASE,
  OWNER,
  REFRESH_TOKEN,
  TEST_PHRASE,
  TRUSTED_TOKEN,
  createServer,
  memorySecretStore,
  servedVault,
  temporaryHome,
  trustMain,
  removeTemporaryHomes,
} from "./accounts.fixture.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemporaryHomes();
});

describe("accounts.add", () => {
  it("returns an owner-approval link immediately and saves it after approval", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake);

    const added = await fixture.server.callTool({
      name: "accounts.add",
      arguments: {
        name: "research",
        caps: { perCallUsd: 0.2, perDayUsd: 2 },
        routerAllowanceUsd: 1,
      },
    });

    expect(added.isError).not.toBe(true);
    expect(added.structuredContent).toMatchObject({
      account: "research",
      caps: { perCallUsd: "0.2", perDayUsd: "2" },
      created: true,
      linked: false,
      autoApproved: false,
      link: {
        userCode: "BCDF-GHJK",
        verificationUri: `${API_BASE}/link`,
        verificationUriComplete: `${API_BASE}/link?code=BCDF-GHJK`,
        expiresInSeconds: 600,
      },
    });

    fake.release("success");
    await vi.waitFor(async () => {
      await fixture.store.reload();
      expect(fixture.store.entry("research")?.link).toMatchObject({ owner: OWNER });
    });
    const accounts = await fixture.server.callTool({ name: "vapi.accounts" });
    expect(accounts.structuredContent).toMatchObject({
      accounts: expect.arrayContaining([
        expect.objectContaining({ name: "research", link: "active" }),
      ]),
    });
    await fixture.server.close();
  });

  it("auto-approves on a trusted device without returning a link code", async () => {
    const fake = new FakeLinkApi();
    fake.autoApproved = true;
    fake.pollAnswer = "success";
    const fixture = await servedVault(fake);
    await trustMain(fixture.store, fixture.secrets, API_BASE);

    const added = await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", caps: { perDayUsd: 2 }, routerAllowanceUsd: 1 },
    });

    expect(added.structuredContent).toMatchObject({
      account: "research",
      created: true,
      linked: true,
      autoApproved: true,
      message: "Account research added and linked on this trusted device.",
    });
    expect(added.structuredContent).not.toHaveProperty("link");
    expect(JSON.stringify(added)).not.toContain("BCDF-GHJK");
    const authorization = fake.requests.find((request) =>
      request.url.endsWith("/oauth/device_authorization"),
    );
    expect(JSON.parse(authorization?.body ?? "{}")).toMatchObject({
      device: "test-host",
      trust_device: true,
      router_allowance_usd: 1,
    });
    expect(authorization?.headers.authorization).toBe(`Bearer ${TRUSTED_TOKEN}`);
    expect(
      fake.requests
        .filter((request) => request.headers.authorization !== undefined)
        .every((request) => new URL(request.url).origin === new URL(API_BASE).origin),
    ).toBe(true);
    await fixture.server.close();
  });

  it("accounts.add with caps.perDayUsd 2 on a trusted device auto-approves with router_allowance_usd 2", async () => {
    const fake = new FakeLinkApi();
    fake.autoApproved = true;
    fake.pollAnswer = "success";
    const fixture = await servedVault(fake);
    await trustMain(fixture.store, fixture.secrets, API_BASE);

    const added = await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", caps: { perDayUsd: 2 } },
    });

    expect(added.structuredContent).toMatchObject({ linked: true, autoApproved: true });
    const authorization = fake.requests.find((request) =>
      request.url.endsWith("/oauth/device_authorization"),
    );
    expect(JSON.parse(authorization?.body ?? "{}")).toMatchObject({
      router_allowance_usd: 2,
      device: "test-host",
      trust_device: true,
    });
    expect(authorization?.headers.authorization).toBe(`Bearer ${TRUSTED_TOKEN}`);
    await fixture.server.close();
  });

  it("accounts.add with link scopes excluding router.use sends no router_allowance_usd", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake, { scopes: ["mcp:call"] });

    const added = await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", caps: { perDayUsd: 2 }, routerAllowanceUsd: 1 },
    });

    expect(added.structuredContent).toMatchObject({ linked: false, autoApproved: false });
    const authorization = fake.requests.find((request) =>
      request.url.endsWith("/oauth/device_authorization"),
    );
    expect(JSON.parse(authorization?.body ?? "{}")).not.toHaveProperty("router_allowance_usd");
    fake.release("access_denied");
    await pendingLinkSettled(fixture.server, "research");
    await fixture.server.close();
  });

  it("never sends a bearer saved for another API origin", async () => {
    const fake = new FakeLinkApi();
    fake.autoApproved = true;
    fake.pollAnswer = "success";
    const fixture = await servedVault(fake);
    await trustMain(fixture.store, fixture.secrets, OTHER_BASE);

    const added = await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research" },
    });

    expect(added.structuredContent).toMatchObject({ linked: true, autoApproved: true });
    expect(fake.requests.every((request) => request.headers.authorization === undefined)).toBe(
      true,
    );
    await fixture.server.close();
  });

  it("writes caps before linking and changes nothing on an idempotent repeat", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake);
    fake.onRequest = async () => {
      const registry = JSON.parse(await readFile(join(fixture.home, "wallets.json"), "utf8")) as {
        wallets: Record<string, { spendCaps: unknown }>;
      };
      expect(registry.wallets.research?.spendCaps).toEqual({
        perCallAtomic: "200000",
        perDayAtomic: "2000000",
      });
    };

    const first = await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", caps: { perCallUsd: 0.2, perDayUsd: 2 } },
    });
    const walletsBefore = await readFile(join(fixture.home, "wallets.json"), "utf8");
    const vaultBefore = await readFile(join(fixture.home, "vault.json"), "utf8");
    const requestsBefore = fake.requests.length;
    const second = await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", caps: { perCallUsd: 0.01, perDayUsd: 0.1 } },
    });

    expect(first.structuredContent).toMatchObject({ created: true });
    expect(second.structuredContent).toMatchObject({
      created: false,
      caps: { perCallUsd: "0.2", perDayUsd: "2" },
      message: "Account research already exists. Nothing was changed.",
      link: { userCode: "BCDF-GHJK" },
    });
    expect(await readFile(join(fixture.home, "wallets.json"), "utf8")).toBe(walletsBefore);
    expect(await readFile(join(fixture.home, "vault.json"), "utf8")).toBe(vaultBefore);
    expect(fake.requests).toHaveLength(requestsBefore);
    fake.release("access_denied");
    await pendingLinkSettled(fixture.server, "research");
    await fixture.server.close();
  });

  it("single-flights concurrent calls for one account name", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake);

    const [first, second] = await Promise.all([
      fixture.server.callTool({ name: "accounts.add", arguments: { name: "research" } }),
      fixture.server.callTool({ name: "accounts.add", arguments: { name: "research" } }),
    ]);

    expect(first.structuredContent).toEqual(second.structuredContent);
    expect(fake.requests.filter((request) => request.url.includes("siwe-nonce"))).toHaveLength(1);
    fake.release("access_denied");
    await pendingLinkSettled(fixture.server, "research");
    await fixture.server.close();
  });

  it("keeps the capped account when linking cannot start and returns no link internals", async () => {
    const fake = new FakeLinkApi();
    fake.onRequest = () => {
      throw new Error(`link start failed with ${ACCESS_TOKEN}`);
    };
    const fixture = await servedVault(fake);

    const added = await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", caps: { perDayUsd: 0.5 } },
    });

    expect(added.isError).not.toBe(true);
    expect(added.structuredContent).toMatchObject({
      account: "research",
      created: true,
      linked: false,
      autoApproved: false,
      caps: { perCallUsd: "0.1", perDayUsd: "0.5" },
      message:
        "Account research was added with its caps, but the link did not start. Run auth.link to try again.",
    });
    expect(added.structuredContent).not.toHaveProperty("link");
    expect(JSON.stringify(added)).not.toContain(ACCESS_TOKEN);
    await fixture.store.reload();
    expect(fixture.store.entry("research")?.link).toBeUndefined();
    await fixture.server.close();
  });

  it.each([
    ["access_denied", "access_denied"],
    ["expired_token", "expired_token"],
    ["clock expiry", "clock"],
  ] as const)(
    "keeps a capped, unlinked account after %s without an unhandled rejection",
    async (_label, outcome) => {
      const fake = new FakeLinkApi();
      let clock = NOW;
      if (outcome === "clock") fake.expiresIn = 1;
      const fixture = await servedVault(fake, {
        now: () => clock,
        ...(outcome === "clock"
          ? {
              sleep: async () => {
                fake.sleepCalls += 1;
                clock += 2_000;
              },
            }
          : {}),
      });
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", listener);
      try {
        const added = await fixture.server.callTool({
          name: "accounts.add",
          arguments: { name: "research", caps: { perCallUsd: 0.03, perDayUsd: 0.3 } },
        });
        expect(added.structuredContent).toMatchObject({ created: true, linked: false });
        if (outcome !== "clock") fake.release(outcome);
        await pendingLinkSettled(fixture.server, "research");
        await fixture.store.reload();
        expect(fixture.store.entry("research")).toMatchObject({
          spendCaps: { perCallAtomic: "30000", perDayAtomic: "300000" },
        });
        expect(fixture.store.entry("research")?.link).toBeUndefined();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", listener);
        await fixture.server.close();
      }
    },
  );

  it("aborts a hanging token poll when the MCP server closes without an unhandled rejection", async () => {
    const fake = new FakeLinkApi();
    fake.hangToken = true;
    const fixture = await servedVault(fake);
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const added = await fixture.server.callTool({
        name: "accounts.add",
        arguments: { name: "research" },
      });
      expect(added.structuredContent).toMatchObject({ linked: false });

      fake.release("pending");
      await vi.waitFor(() => expect(fake.tokenSignals).toHaveLength(1));
      expect(fake.tokenSignals[0]?.aborted).toBe(false);

      await fixture.server.close();

      expect(fake.tokenSignals[0]?.aborted).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
      await fixture.server.close();
    }
  });

  it("refuses a protected, locked vault without registering or requesting", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake);
    await protectVault({
      path: join(fixture.home, "vault.json"),
      secrets: fixture.secrets,
      password: "test-vault-password",
      env: {},
    });
    const lockedStore = await WalletStore.open(fixture.home, { secrets: fixture.secrets, env: {} });
    const server = createServer({
      home: fixture.home,
      store: lockedStore,
      secrets: fixture.secrets,
      fake,
      account: fixture.account,
    });

    const result = await server.callTool({
      name: "accounts.add",
      arguments: { name: "research" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("vapi vault unlock");
    expect(JSON.stringify(result.content)).toContain("VAPI_VAULT_PASSWORD");
    await lockedStore.reload();
    expect(lockedStore.has("research")).toBe(false);
    expect(fake.requests).toEqual([]);
    await server.close();
    await fixture.server.close();
  });

  it("reports missing setup state and can create without linking", async () => {
    const fake = new FakeLinkApi();
    const noStore = createVapiServer({
      account: privateKeyToAccount(FALLBACK_KEY),
      config: getDefaultConfig({}),
      env: {},
      fetchImpl: fake.fetch as typeof fetch,
    });
    const withoutStore = await noStore.callTool({
      name: "accounts.add",
      arguments: { name: "research" },
    });
    expect(withoutStore).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "No wallet store is available on this machine, so accounts cannot be changed. Run vapi setup.",
        },
      ],
    });
    await noStore.close();

    const emptyHome = await temporaryHome("vapi-mcp-accounts-empty-");
    const emptySecrets = memorySecretStore();
    const emptyStore = await WalletStore.open(emptyHome, { secrets: emptySecrets, env: {} });
    const noVault = createServer({
      home: emptyHome,
      store: emptyStore,
      secrets: emptySecrets,
      fake,
      account: privateKeyToAccount(FALLBACK_KEY),
    });
    const withoutVault = await noVault.callTool({
      name: "accounts.add",
      arguments: { name: "research" },
    });
    expect(withoutVault.isError).toBe(true);
    expect(JSON.stringify(withoutVault.content)).toContain("No vault yet. Run vapi setup.");
    expect(emptyStore.has("research")).toBe(false);
    await noVault.close();

    const fixture = await servedVault(fake);
    const localOnly = await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "local-only", caps: { perDayUsd: 2 }, link: false },
    });
    expect(localOnly.structuredContent).toMatchObject({
      account: "local-only",
      linked: false,
      autoApproved: false,
      caps: { perCallUsd: "0.1", perDayUsd: "2" },
      message: "Account local-only added with its caps. Linking was skipped.",
    });
    expect(fake.requests).toEqual([]);
    await fixture.server.close();
  });

  it("audits one secret-free creation and none for an idempotent repeat", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake, { env: { CLAUDECODE: "1" } });

    await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", link: false },
    });
    await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", link: false },
    });

    const entries = (await readAuditLog(fixture.home)).filter(
      (entry) => entry.event === "wallet.create",
    );
    expect(entries).toEqual([
      {
        time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
        event: "wallet.create",
        wallet: "research",
        tty: false,
        agentMarker: "CLAUDECODE",
        detail: "mcp accounts.add",
      },
    ]);
    const audit = await readFile(join(fixture.home, "audit.log"), "utf8");
    expect(audit).not.toContain(TEST_PHRASE);
    expect(audit).not.toContain(DEVICE_CODE);
    expect(audit).not.toContain(ACCESS_TOKEN);
    expect(audit).not.toContain(REFRESH_TOKEN);
    await fixture.server.close();
  });
});

describe("accounts.caps", () => {
  it("lowers caps and the ceiling, refuses raises and off without changing storage", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake);
    await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", caps: { perCallUsd: 0.2, perDayUsd: 2 }, link: false },
    });

    const lowered = await fixture.server.callTool({
      name: "accounts.caps",
      arguments: { name: "research", perDayUsd: 1 },
    });
    expect(lowered.structuredContent).toMatchObject({
      account: "research",
      caps: { perCallUsd: "0.2", perDayUsd: "1" },
      message: "Account research caps lowered to 0.2 USD per call and 1 USD per day.",
    });
    await fixture.store.reload();
    expect(fixture.store.entry("research")?.spendCaps).toEqual({
      perCallAtomic: "200000",
      perDayAtomic: "1000000",
    });
    const beforeRaise = await readFile(join(fixture.home, "wallets.json"), "utf8");

    const raised = await fixture.server.callTool({
      name: "accounts.caps",
      arguments: { name: "research", perDayUsd: 5 },
    });
    expect(raised).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "Raise caps in the terminal: vapi accounts caps research --per-day 5",
        },
      ],
    });
    expect(await readFile(join(fixture.home, "wallets.json"), "utf8")).toBe(beforeRaise);

    const loweredCeiling = await fixture.server.callTool({
      name: "accounts.caps",
      arguments: { name: "research", ceilingUsd: 2 },
    });
    expect(loweredCeiling.structuredContent).toMatchObject({
      account: "research",
      caps: { perCallUsd: "0.2", perDayUsd: "1", ceilingUsd: "2" },
    });
    await fixture.store.reload();
    expect(fixture.store.ceilingCaps("research").ceilingAtomic).toBe(2_000_000n);
    const beforeCeilingRefusals = await readFile(join(fixture.home, "wallets.json"), "utf8");

    const raisedCeiling = await fixture.server.callTool({
      name: "accounts.caps",
      arguments: { name: "research", ceilingUsd: 6 },
    });
    expect(raisedCeiling).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "Raise the ceiling in the terminal: vapi accounts caps research --ceiling 6",
        },
      ],
    });
    const disabledCeiling = await fixture.server.callTool({
      name: "accounts.caps",
      arguments: { name: "research", ceilingUsd: "off" },
    });
    expect(disabledCeiling).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "Turn off the ceiling in the terminal: vapi accounts caps research --ceiling off",
        },
      ],
    });
    expect(await readFile(join(fixture.home, "wallets.json"), "utf8")).toBe(beforeCeilingRefusals);

    const missing = await fixture.server.callTool({
      name: "accounts.caps",
      arguments: { name: "research" },
    });
    expect(missing).toEqual({
      isError: true,
      content: [{ type: "text", text: "Set at least one of perCallUsd, perDayUsd or ceilingUsd." }],
    });
    const audit = await readAuditLog(fixture.home);
    expect(audit.filter((entry) => entry.event === "wallet.caps")).toEqual([
      expect.objectContaining({
        wallet: "research",
        tty: false,
        detail: "0.2 USD per call, 1 USD per day, ceilingUsd=5",
      }),
      expect.objectContaining({
        wallet: "research",
        tty: false,
        detail: "0.2 USD per call, 1 USD per day, ceilingUsd=2",
      }),
    ]);
    await fixture.server.close();
  });

  it("does not let overlapping MCP reductions restore a lower ceiling", async () => {
    const fake = new FakeLinkApi();
    const fixture = await servedVault(fake);
    await fixture.server.callTool({
      name: "accounts.add",
      arguments: { name: "research", link: false },
    });
    const otherStore = await WalletStore.open(fixture.home, {
      secrets: fixture.secrets,
      env: {},
    });
    const otherServer = createServer({
      home: fixture.home,
      store: otherStore,
      secrets: fixture.secrets,
      fake,
      account: fixture.account,
    });

    await Promise.all([
      fixture.server.callTool({
        name: "accounts.caps",
        arguments: { name: "research", ceilingUsd: 2 },
      }),
      otherServer.callTool({
        name: "accounts.caps",
        arguments: { name: "research", ceilingUsd: 4 },
      }),
    ]);

    await fixture.store.reload();
    expect(fixture.store.ceilingCaps("research").ceilingAtomic).toBe(2_000_000n);
    await otherServer.close();
    await fixture.server.close();
  });

  it("returns the setup message when there is no wallet store", async () => {
    const server = createVapiServer({
      account: privateKeyToAccount(FALLBACK_KEY),
      config: getDefaultConfig({}),
      env: {},
      fetchImpl: () => Promise.reject(new Error("No request expected.")),
    });

    const result = await server.callTool({
      name: "accounts.caps",
      arguments: { name: "research", perDayUsd: 1 },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Run vapi setup.");
    await server.close();
  });
});

async function pendingLinkSettled(
  server: ReturnType<typeof createVapiServer>,
  name: string,
): Promise<void> {
  await vi.waitFor(async () => {
    const repeated = await server.callTool({ name: "accounts.add", arguments: { name } });
    expect(repeated.structuredContent).not.toHaveProperty("link");
  });
}
