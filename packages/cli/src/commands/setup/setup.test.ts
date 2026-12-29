import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createFileSecretStore,
  fileSecretStore,
  KeystoreError,
  osSecretStore,
  type SecretStore,
  VAULT_KEY_ACCOUNT,
  WalletStore,
} from "@vapi-network/core";
import {
  AgentLinkError,
  agentSecretAccounts,
  type DeviceLinkStart,
  type LinkResult,
  type pollDeviceLink,
  type startDeviceLink,
} from "@vapi-network/core/agent-link";
import { backupKeyAccount } from "@vapi-network/core/cloud-backup";

import { runCli as runCliWithDependencies, type CliDependencies, type CliIo } from "../../cli.js";
import { type CliPrompts } from "../../cli-context.js";

vi.mock("@vapi-network/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@vapi-network/core")>();
  return {
    ...core,
    osSecretStore: vi.fn(() => {
      throw new Error("A setup test must inject its OS probe.");
    }),
    secretStore: (options?: Parameters<typeof core.secretStore>[0]) => {
      if (core.readSecretBackend(options?.home) !== "file") {
        throw new Error("A setup test must inject a secret store or pin the file backend.");
      }
      return core.secretStore(options);
    },
  };
});

const RECOVERY_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const VECTOR_ADDRESS = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
const OWNER = "0x1111111111111111111111111111111111111111" as const;
const START: DeviceLinkStart = {
  clientId: "agent_main",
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
    accessToken: "access-token-that-must-stay-secret",
    refreshToken: "refresh-token-that-must-stay-secret",
    expiresAt: Number.MAX_SAFE_INTEGER,
    scopes: ["mcp:call", "router.use"],
  },
  owner: OWNER,
  routerKey: "router-key-that-must-stay-secret",
  routerBaseUrl: "https://router.vapinetwork.ai",
};
const CUSTODY_NOTICE = [
  "This wallet is yours. vAPI has no copy of the key and cannot recover it.",
  "If you lose this machine and your recovery phrase, the funds are gone.",
].join("\n");
const SETUP_CHOICE = "Create a new wallet, or restore one from a recovery phrase? [new/restore] ";
const LINK_CHOICE = "Link this wallet to your vAPI account? [Y/n] ";
const CLOUD_BACKUP_HINT = "Encrypted cloud backup: run vapi backup --cloud.";
const LOGIN_HINT = "Not linked. Run vapi login to link it to your vAPI account.";
const PRIVATE_KEY = `0x${"1".padStart(64, "0")}`;
const IMPORTED_ADDRESS = "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf";

const originalHome = process.env.VAPI_HOME;
const originalVaultPassword = process.env.VAPI_VAULT_PASSWORD;
const homes: string[] = [];
const secretStores = new Map<string, SecretStore>();

afterEach(async () => {
  restoreEnvironment("VAPI_HOME", originalHome);
  restoreEnvironment("VAPI_VAULT_PASSWORD", originalVaultPassword);
  vi.mocked(osSecretStore).mockReset();
  secretStores.clear();
  await Promise.all(homes.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("vapi setup", () => {
  it("tells a headless Linux user how to continue when no keyring works", async () => {
    const home = await temporaryHome("vapi-setup-no-keyring-");
    const captured = captureIo();

    expect(
      await runCliWithDependencies(["setup", "--no-cloud-backup"], captured.io, {
        ...baseDependencies(),
        agentLink: linkMocks().operations,
        secretBackendProbe: brokenLinuxStore(),
        env: {},
      }),
    ).toBe(1);

    expect(captured.stderr.join("\n")).toContain("VAPI_VAULT_PASSWORD");
    expect(captured.stderr.join("\n")).toContain("own computer");
    for (const name of ["vault.json", "secret-store.json", "secrets.json"]) {
      expect(await fileExists(join(home, name))).toBe(false);
    }
    expectNoSecretLeak(captured);
  });

  it("creates a file-backed vault when VAPI_VAULT_PASSWORD is set", async () => {
    const home = await temporaryHome("vapi-setup-file-");
    const env = { VAPI_VAULT_PASSWORD: "correct horse battery" };
    process.env.VAPI_VAULT_PASSWORD = env.VAPI_VAULT_PASSWORD;
    const captured = captureIo();

    expect(
      await runCliWithDependencies(["setup", "--no-cloud-backup"], captured.io, {
        ...baseDependencies(),
        agentLink: linkMocks().operations,
        prompts: scriptedPrompts({ [SETUP_CHOICE]: "new" }).prompts,
        secretBackendProbe: brokenLinuxStore(),
        env,
      }),
    ).toBe(0);

    expect(JSON.parse(await readFile(join(home, "secret-store.json"), "utf8"))).toEqual({
      v: 1,
      backend: "file",
    });
    expect(await fileExists(join(home, "vault.json"))).toBe(true);
    const path = join(home, "secrets.json");
    const raw = await readFile(path, "utf8");
    expect(JSON.parse(raw)).toMatchObject({
      entries: { [VAULT_KEY_ACCOUNT]: { ciphertext: expect.any(String) } },
    });
    const deviceKey = await fileSecretStore({ path, env }).get(VAULT_KEY_ACCOUNT);
    expect(deviceKey).toBeDefined();
    expect(raw).not.toContain(deviceKey!);
    for (const secret of [
      env.VAPI_VAULT_PASSWORD,
      RESULT.tokens.accessToken,
      RESULT.tokens.refreshToken,
      RESULT.routerKey!,
    ]) {
      expect(raw).not.toContain(secret);
      expect([...captured.stdout, ...captured.stderr].join("\n")).not.toContain(secret);
    }
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, "secret-store.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    expectNoSecretLeak(captured);
  }, 15_000);

  it.each([false, true])(
    "hides the recovery phrase in file mode with an agent marker and interactive %s",
    async (interactive) => {
      const home = await temporaryHome("vapi-setup-file-agent-");
      const env = { VAPI_VAULT_PASSWORD: "correct horse battery", CLAUDECODE: "1" };
      process.env.VAPI_VAULT_PASSWORD = env.VAPI_VAULT_PASSWORD;
      const captured = captureIo();
      const prompts = scriptedPrompts({});
      const link = linkMocks();

      expect(
        await runCliWithDependencies(["setup", "--no-cloud-backup"], captured.io, {
          ...baseDependencies(),
          agentLink: link.operations,
          prompts: prompts.prompts,
          secretBackendProbe: brokenLinuxStore(),
          interactive,
          env,
        }),
      ).toBe(0);

      expect(await fileExists(join(home, "vault.json"))).toBe(true);
      expect(captured.stdout).toContain(
        "Recovery phrase: run vapi backup yourself in a terminal to see it.",
      );
      expect(captured.stdout.join("\n")).toContain(join(home, "vault.json"));
      expect(captured.stdout.join("\n")).toMatch(/VAPI_HOME.*restart/u);
      expect(captured.stdout.join("\n")).toContain("before funding");
      expect(captured.stdout.join("\n")).not.toContain("These 12 words restore this wallet");
      expect(prompts.prompted).toEqual([]);
      expect(link.start).not.toHaveBeenCalled();
      expectNoSecretLeak(captured);
    },
    15_000,
  );

  it("never re-chooses the backend for an existing vault", async () => {
    const home = await temporaryHome("vapi-setup-existing-backend-");
    const link = linkMocks();
    expect(
      await runCli(["setup", "--no-cloud-backup"], captureIo().io, {
        ...baseDependencies(),
        agentLink: link.operations,
      }),
    ).toBe(0);
    await rm(join(home, "secret-store.json"), { force: true });
    const originalVault = await readFile(join(home, "vault.json"), "utf8");
    const probe = brokenLinuxStore();

    expect(
      await runCli(["setup", "--no-cloud-backup"], captureIo().io, {
        ...baseDependencies(),
        agentLink: link.operations,
        secretBackendProbe: probe,
      }),
    ).toBe(0);

    expect(await fileExists(join(home, "secret-store.json"))).toBe(false);
    expect(await readFile(join(home, "vault.json"), "utf8")).toBe(originalVault);
    expect(probe.set).not.toHaveBeenCalled();
    expect(probe.get).not.toHaveBeenCalled();
    expect(probe.remove).not.toHaveBeenCalled();
  });

  it("does not choose a backend when a secret store is injected without a probe", async () => {
    const home = await temporaryHome("vapi-setup-injected-backend-");
    expect(
      await runCli(["setup", "--no-cloud-backup"], captureIo().io, {
        ...baseDependencies(),
        agentLink: linkMocks().operations,
      }),
    ).toBe(0);
    expect(await fileExists(join(home, "secret-store.json"))).toBe(false);
    expect(osSecretStore).not.toHaveBeenCalled();
  });

  it("probes the raw OS store when retrying after a partial file-backed setup", async () => {
    const home = await temporaryHome("vapi-setup-stale-file-pin-");
    const env = { VAPI_VAULT_PASSWORD: "correct horse battery" };
    process.env.VAPI_VAULT_PASSWORD = env.VAPI_VAULT_PASSWORD;
    await createFileSecretStore({ path: join(home, "secrets.json"), env });
    await writeFile(join(home, "secret-store.json"), JSON.stringify({ v: 1, backend: "file" }));
    const probe = brokenLinuxStore();
    vi.mocked(osSecretStore).mockReturnValueOnce(probe);

    expect(
      await runCliWithDependencies(["setup", "--no-cloud-backup"], captureIo().io, {
        ...baseDependencies(),
        agentLink: linkMocks().operations,
        env,
      }),
    ).toBe(0);

    expect(osSecretStore).toHaveBeenCalledExactlyOnceWith({ env });
    expect(probe.set).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^setup-probe-/u),
      "ok",
    );
    expect(JSON.parse(await readFile(join(home, "secret-store.json"), "utf8"))).toEqual({
      v: 1,
      backend: "file",
    });
  }, 15_000);

  it("creates a wallet, offers linking, and shows the linked owner and next commands", async () => {
    const home = await temporaryHome("vapi-setup-new-");
    const link = linkMocks();
    const prompts = scriptedPrompts({ [SETUP_CHOICE]: "", [LINK_CHOICE]: "" });
    const openUrl = vi.fn(() => true);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        wallet: OWNER,
        chain: "eip155:8453",
        identity: { erc8004Id: "42", agentCount: 1, registry: "0xregistry", name: "Weather Desk" },
      }),
    );
    const captured = captureIo();

    expect(
      await runCli(["setup"], captured.io, {
        ...baseDependencies(fetchImpl),
        interactive: true,
        prompts: prompts.prompts,
        agentLink: link.operations,
        openUrl,
      }),
    ).toBe(0);

    const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
    const address = await requiredAddress(store, "main");
    expect(captured.stdout).toContain(CUSTODY_NOTICE);
    expect(captured.stdout).toContain(
      "Recovery phrase: run vapi backup yourself in a terminal to see it.",
    );
    expect(captured.stdout).toContain(loginInstructions("main", address));
    expect(captured.stdout.slice(-6)).toEqual([
      `Wallet: main (${address})`,
      "Linked to 0x1111…1111 (Weather Desk)",
      "Fund it: vapi fund",
      'vapi search "weather"',
      'vapi router chat --model <id> "hello"',
      "vapi task search",
    ]);
    expect(captured.stderr).toEqual([]);
    expect(prompts.prompted).toEqual([SETUP_CHOICE, LINK_CHOICE]);
    expect(openUrl).toHaveBeenCalledWith(START.verificationUriComplete);
    expect(link.start).toHaveBeenCalledOnce();
    expect(await fileExists(join(home, "vault.json"))).toBe(true);
    expect(store.defaultName).toBe("main");
    expect(store.entry("main")?.link?.owner).toBe(OWNER);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [identityUrl, identityRequest] = fetchImpl.mock.calls[0]!;
    expect(new URL(String(identityUrl)).pathname).toBe(`/api/call/identity/${OWNER}`);
    expect(identityRequest?.method).toBe("GET");
    expectNoSecretLeak(captured);
  });

  it.each([[], ["--no-cloud-backup"]])(
    "setup does not prompt for cloud backup and accepts the compatibility flag (%j)",
    async (...flags: string[]) => {
      await temporaryHome("vapi-setup-no-cloud-prompt-");
      const link = linkMocks();
      const prompts = scriptedPrompts({ [SETUP_CHOICE]: "new", [LINK_CHOICE]: "yes" });
      const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("Identity unavailable"));
      const captured = captureIo();

      expect(
        await runCli(["setup", ...flags], captured.io, {
          ...baseDependencies(fetchImpl),
          interactive: true,
          prompts: prompts.prompts,
          agentLink: link.operations,
          openUrl: vi.fn(() => true),
        }),
      ).toBe(0);

      expect(prompts.prompted).toEqual([SETUP_CHOICE, LINK_CHOICE]);
      expect(captured.stdout.filter((line) => line === CLOUD_BACKUP_HINT)).toHaveLength(1);
      expect(captured.stdout).toContain("Linked to 0x1111…1111");
      expect(fetchImpl).toHaveBeenCalledOnce();
      expectNoSecretLeak(captured);
    },
  );

  it("qualifies next commands when VAPI_WALLET selects a different wallet", async () => {
    const home = await temporaryHome("vapi-setup-next-account-");
    const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
    const { account } = await store.create("main");
    await store.create("researcher");
    const dependencies = { ...baseDependencies(), env: { VAPI_WALLET: "researcher" } };
    const human = captureIo();
    expect(await runCli(["setup"], human.io, dependencies)).toBe(0);
    expect(human.stdout).toContain(`Wallet: main (${account.address})`);
    expect(human.stdout).toContain("Fund it: vapi fund --account main");
    expect(human.stdout).toContain('vapi router chat --account main --model <id> "hello"');
    expect(human.stdout).toContain(
      "Not linked. Run vapi login --account main to link it to your vAPI account.",
    );
    const json = captureIo();
    expect(await runCli(["setup", "--json"], json.io, dependencies)).toBe(0);
    expect(JSON.parse(json.stdout[0]!)).toMatchObject({
      account: "main",
      address: account.address,
    });
    expect(json.stderr).toContain(
      "Not linked. Run vapi login --account main to link it to your vAPI account.",
    );
  });

  it("only offers to link an existing unlinked main account", async () => {
    await temporaryHome("vapi-setup-link-");
    expect(await runCli(["init", "--json"], captureIo().io, baseDependencies())).toBe(0);
    const link = linkMocks();
    const prompts = scriptedPrompts({ [LINK_CHOICE]: "y" });
    const captured = captureIo();

    expect(
      await runCli(["setup"], captured.io, {
        ...baseDependencies(),
        interactive: true,
        prompts: prompts.prompts,
        agentLink: link.operations,
        openUrl: vi.fn(() => true),
      }),
    ).toBe(0);

    expect(link.start).toHaveBeenCalledOnce();
    expect(prompts.prompted).toEqual([LINK_CHOICE]);
    expect(captured.stdout).toContain("Linked to 0x1111…1111");
    expect(captured.stdout).not.toContain(CUSTODY_NOTICE);
  });

  it("keeps a declined link local and prints the login hint", async () => {
    const home = await temporaryHome("vapi-setup-local-");
    const prompts = scriptedPrompts({ [SETUP_CHOICE]: "new", [LINK_CHOICE]: "n" });
    const link = linkMocks();
    const captured = captureIo();
    const dependencies = { ...baseDependencies(), agentLink: link.operations };

    expect(
      await runCli(["setup"], captured.io, {
        ...dependencies,
        interactive: true,
        prompts: prompts.prompts,
      }),
    ).toBe(0);
    expect(prompts.prompted).toEqual([SETUP_CHOICE, LINK_CHOICE]);
    expect(link.start).not.toHaveBeenCalled();
    expect(captured.stdout).toContain(LOGIN_HINT);
    const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
    expect(store.entry("main")?.link).toBeUndefined();
    expectNoSecretLeak(captured);

    const json = captureIo();
    expect(await runCli(["setup", "--json"], json.io, dependencies)).toBe(0);
    expect(JSON.parse(json.stdout[0]!)).toMatchObject({
      vault: "existing",
      linked: false,
      steps: [],
    });
  });

  it("does not prompt or link again when the wallet is already linked", async () => {
    const home = await temporaryHome("vapi-setup-again-");
    const link = linkMocks();
    const dependencies = { ...baseDependencies(), agentLink: link.operations };
    expect(await runCli(["setup", "--yes"], captureIo().io, dependencies)).toBe(0);
    const originalVault = await readFile(join(home, "vault.json"), "utf8");
    link.start.mockClear();
    const prompts = scriptedPrompts({});
    const captured = captureIo();

    expect(
      await runCli(["setup"], captured.io, {
        ...dependencies,
        interactive: true,
        prompts: prompts.prompts,
      }),
    ).toBe(0);

    expect(prompts.prompted).toEqual([]);
    expect(captured.stdout).toContain("Linked to 0x1111…1111");
    expect(link.start).not.toHaveBeenCalled();
    expect(await readFile(join(home, "vault.json"), "utf8")).toBe(originalVault);
    expectNoSecretLeak(captured);
  });

  it("restores funded accounts from a prompted phrase and links the default", async () => {
    const home = await temporaryHome("vapi-setup-restore-");
    const link = linkMocks();
    const prompts = scriptedPrompts({
      [SETUP_CHOICE]: "restore",
      "Recovery phrase: ": RECOVERY_PHRASE,
      [LINK_CHOICE]: "y",
    });
    const captured = captureIo();

    expect(
      await runCli(["setup", "--no-cloud-backup"], captured.io, {
        ...baseDependencies(fundedVectorRpc()),
        interactive: true,
        prompts: prompts.prompts,
        agentLink: link.operations,
        openUrl: vi.fn(() => true),
      }),
    ).toBe(0);

    const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
    expect(store.names()).toEqual(["account-1"]);
    expect(store.defaultName).toBe("account-1");
    expect(await store.readAddress("account-1")).toBe(VECTOR_ADDRESS);
    expect(store.entry("account-1")?.link).toBeDefined();
    expect(captured.stdout[0]).toBe(
      "Vault restored with 1 account(s): account-1. 6 address(es) scanned.",
    );
    expect(captured.stdout.join("\n")).toContain("Code          BCDF-GHJK");
    expect(captured.stdout).toContain(`Wallet: account-1 (${VECTOR_ADDRESS})`);
    expect(prompts.prompted).toEqual([SETUP_CHOICE, "Recovery phrase: ", LINK_CHOICE]);
    expectNoSecretLeak(captured);
  });

  it("fails closed without creating a vault when restore discovery cannot read the chain", async () => {
    const home = await temporaryHome("vapi-setup-restore-error-");
    const prompts = scriptedPrompts({
      [SETUP_CHOICE]: "restore",
      "Recovery phrase: ": RECOVERY_PHRASE,
      [LINK_CHOICE]: "y",
    });
    const captured = captureIo();

    expect(
      await runCli(["setup"], captured.io, {
        ...baseDependencies(
          vi.fn<typeof fetch>(async () => {
            throw new Error("RPC unavailable");
          }),
        ),
        interactive: true,
        prompts: prompts.prompts,
        agentLink: linkMocks().operations,
      }),
    ).toBe(1);
    expect(captured.stderr.join("\n")).toContain("Could not read the USDC balance");
    expect(await fileExists(join(home, "vault.json"))).toBe(false);
  });

  it("rejects positional recovery words as one usage-error line", async () => {
    await temporaryHome("vapi-setup-argv-");
    const captured = captureIo();

    expect(await runCli(["setup", "some", "words"], captured.io, baseDependencies())).toBe(2);
    expect(captured.stdout).toEqual([]);
    expect(captured.stderr).toEqual([
      "vapi setup accepts --yes, --no-link, --import, --networks <base,arc>, --no-cloud-backup and --accounts <n> (1-10000). Type a recovery phrase at the hidden prompt.",
    ]);
  });

  it("restores a fixed number of accounts without reading balances", async () => {
    const home = await temporaryHome("vapi-setup-fixed-restore-");
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("balance RPC must not be called");
    });
    const captured = captureIo();

    expect(
      await runCli(["setup", "--accounts", "3", "--no-link"], captured.io, {
        ...baseDependencies(fetchImpl),
        interactive: true,
        prompts: scriptedPrompts({
          [SETUP_CHOICE]: "restore",
          "Recovery phrase: ": RECOVERY_PHRASE,
        }).prompts,
        agentLink: linkMocks().operations,
        openUrl: vi.fn(() => true),
      }),
    ).toBe(0);

    const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
    expect(store.names()).toEqual(["account-1", "account-2", "account-3"]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(captured.stdout).toContain(
      "Vault restored with 3 account(s): account-1, account-2, account-3. 0 address(es) scanned.",
    );
    expectNoSecretLeak(captured);
  });

  it("rejects invalid fixed account counts before prompting", async () => {
    await temporaryHome("vapi-setup-invalid-count-");
    const captured = captureIo();

    expect(await runCli(["setup", "--accounts", "0"], captured.io, baseDependencies())).toBe(2);
    expect(captured.stderr).toEqual([
      "--accounts must be a positive integer no greater than 10000.",
    ]);
  });

  it("imports main using the hidden private-key prompt", async () => {
    const home = await temporaryHome("vapi-setup-import-");
    const secret = vi.fn(async () => PRIVATE_KEY);
    const line = vi.fn(async () => "n");
    const captured = captureIo();

    expect(
      await runCli(["setup", "--import"], captured.io, {
        ...baseDependencies(),
        interactive: true,
        prompts: { secret, line },
      }),
    ).toBe(0);
    expect(secret).toHaveBeenCalledExactlyOnceWith("Private key: ");
    expect(line).toHaveBeenCalledExactlyOnceWith(LINK_CHOICE);
    const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
    expect(store.defaultName).toBe("main");
    expect(store.names()).toEqual(["main"]);
    expect(await store.readAddress("main")).toBe(IMPORTED_ADDRESS);
    expectNoSecretLeak(captured);
  });

  it("can retry setup import after an invalid scalar without creating a vault", async () => {
    const home = await temporaryHome("vapi-setup-import-retry-");
    const secret = vi.fn(async () => PRIVATE_KEY).mockResolvedValueOnce(`0x${"0".repeat(64)}`);
    const dependencies = { ...baseDependencies(), interactive: true, prompts: { secret } };
    const failed = captureIo();

    expect(await runCli(["setup", "--import", "--no-link"], failed.io, dependencies)).toBe(1);
    expect(await fileExists(join(home, "vault.json"))).toBe(false);
    expectNoSecretLeak(failed);

    expect(await runCli(["setup", "--import", "--no-link"], captureIo().io, dependencies)).toBe(0);
    const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
    expect(await store.readAddress("main")).toBe(IMPORTED_ADDRESS);
  });

  it.each([
    { form: "flag", args: ["--key", PRIVATE_KEY] },
    { form: "assignment", args: [`--key=${PRIVATE_KEY}`] },
    { form: "positional", args: [PRIVATE_KEY] },
  ])("refuses an argv private key with the accounts import error ($form)", async ({ args }) => {
    const home = await temporaryHome("vapi-setup-argv-key-");
    const prompts = scriptedPrompts({});
    const dependencies = { ...baseDependencies(), interactive: true, prompts: prompts.prompts };
    const expected = captureIo();
    const captured = captureIo();

    expect(
      await runCli(["accounts", "import", "main", ...args, "--json"], expected.io, dependencies),
    ).toBe(2);
    expect(await runCli(["setup", "--import", ...args, "--json"], captured.io, dependencies)).toBe(
      2,
    );
    expect(captured.stdout).toHaveLength(1);
    expect(JSON.parse(captured.stdout[0]!)).toEqual({
      error:
        "Private keys never go in argv. Use the private-key prompt, --key-file, or --keystore.",
      exitCode: 2,
    });
    expect(captured.stdout).toEqual(expected.stdout);
    expect(prompts.prompted).toEqual([]);
    expect(await fileExists(join(home, "vault.json"))).toBe(false);
    expectNoSecretLeak(captured);
  });

  it.each([
    { interactive: false, flags: [] },
    { interactive: true, flags: ["--json"] },
  ])(
    "refuses a private-key import in non-interactive mode (%j)",
    async ({ interactive, flags }) => {
      const home = await temporaryHome("vapi-setup-no-terminal-key-");
      const prompts = scriptedPrompts({});
      const captured = captureIo();

      expect(
        await runCli(["setup", "--import", ...flags], captured.io, {
          ...baseDependencies(),
          interactive,
          prompts: prompts.prompts,
        }),
      ).toBe(1);
      expect([...captured.stdout, ...captured.stderr].join("\n")).toContain(
        "Importing a private key needs an interactive terminal. Run vapi setup --import.",
      );
      expect(prompts.prompted).toEqual([]);
      expect(await fileExists(join(home, "vault.json"))).toBe(false);
      expectNoSecretLeak(captured);
    },
  );

  it("rejects --import for an existing vault before asking for the key", async () => {
    const home = await temporaryHome("vapi-setup-no-replace-");
    expect(await runCli(["setup", "--json"], captureIo().io, baseDependencies())).toBe(0);
    const before = await readFile(join(home, "vault.json"), "utf8");
    const prompts = scriptedPrompts({});
    const captured = captureIo();
    expect(
      await runCli(["setup", "--import"], captured.io, {
        ...baseDependencies(),
        interactive: true,
        prompts: prompts.prompts,
      }),
    ).toBe(2);
    expect(captured.stderr).toEqual([
      "A vault already exists. Use vapi accounts import <name> to import another wallet.",
    ]);
    expect(prompts.prompted).toEqual([]);
    expect(await readFile(join(home, "vault.json"), "utf8")).toBe(before);
    expectNoSecretLeak(captured);
  });

  it.each<{ interactive: boolean; flags: string[]; env?: Record<string, string> }>([
    { interactive: true, flags: ["--yes", "--no-link", "--json"] },
    { interactive: true, flags: ["--json"] },
    { interactive: false, flags: [] },
    { interactive: true, flags: [], env: { CLAUDECODE: "1" } },
  ])(
    "never prompts or links without consent in non-interactive setup (%j)",
    async ({ flags, interactive, env = {} }) => {
      const home = await temporaryHome("vapi-setup-json-");
      const captured = captureIo();
      const prompts = scriptedPrompts({
        [SETUP_CHOICE]: "restore",
        "Recovery phrase: ": RECOVERY_PHRASE,
      });
      const link = linkMocks();

      expect(
        await runCli(["setup", ...flags], captured.io, {
          ...baseDependencies(),
          interactive,
          env,
          prompts: prompts.prompts,
          agentLink: link.operations,
        }),
      ).toBe(0);

      expect(prompts.prompted).toEqual([]);
      expect(link.start).not.toHaveBeenCalled();
      const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
      const address = await requiredAddress(store, "main");
      if (flags.includes("--json")) {
        expect(captured.stdout).toHaveLength(1);
        expect(JSON.parse(captured.stdout[0]!)).toEqual({
          vault: "created",
          account: "main",
          address,
          linked: false,
          steps: ["config", "vault"],
          cloudBackup: "off",
        });
        expect(captured.stderr.join("\n")).toContain(join(home, "vault.json"));
        expect(captured.stderr.join("\n")).toContain("before funding");
        expect(captured.stderr).toContain(LOGIN_HINT);
        expect(captured.stderr.filter((line) => line === CLOUD_BACKUP_HINT)).toHaveLength(1);
      } else {
        expect(captured.stdout).toContain(LOGIN_HINT);
      }
      expectNoSecretLeak(captured);
    },
  );

  it("links with --yes --json without asking or opening a browser", async () => {
    await temporaryHome("vapi-setup-yes-json-");
    const prompts = scriptedPrompts({});
    const link = linkMocks();
    const openUrl = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>();
    const captured = captureIo();

    expect(
      await runCli(["setup", "--yes", "--json"], captured.io, {
        ...baseDependencies(fetchImpl),
        interactive: true,
        prompts: prompts.prompts,
        agentLink: link.operations,
        openUrl,
      }),
    ).toBe(0);

    expect(captured.stdout).toHaveLength(1);
    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({
      linked: true,
      cloudBackup: "off",
      steps: ["config", "vault", "link"],
    });
    expect(captured.stderr.join("\n")).toContain("Code          BCDF-GHJK");
    expect(link.start).toHaveBeenCalledOnce();
    expect(prompts.prompted).toEqual([]);
    expect(openUrl).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expectNoSecretLeak(captured);
  });

  it.each(["start", "poll"] as const)(
    "keeps setup local on a link HTTP error from %s",
    async (phase) => {
      const home = await temporaryHome("vapi-setup-link-offline-");
      const link = linkMocks();
      link[phase].mockRejectedValueOnce(new AgentLinkError("http", "Platform unreachable"));
      const captured = captureIo();

      expect(
        await runCli(["setup", "--yes", "--json"], captured.io, {
          ...baseDependencies(),
          agentLink: link.operations,
        }),
      ).toBe(0);

      expect(captured.stdout).toHaveLength(1);
      expect(JSON.parse(captured.stdout[0]!)).toMatchObject({
        vault: "created",
        linked: false,
        steps: ["config", "vault"],
      });
      expect(captured.stderr).toContain(LOGIN_HINT);
      const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
      expect(store.entry("main")?.link).toBeUndefined();
      expectNoSecretLeak(captured);
    },
  );

  it("keeps setup local when the link start answers with an invalid response", async () => {
    const home = await temporaryHome("vapi-setup-link-invalid-start-");
    const link = linkMocks();
    link.start.mockRejectedValueOnce(
      new AgentLinkError("invalid_response", "The vAPI agent link response was invalid."),
    );
    const captured = captureIo();

    expect(
      await runCli(["setup", "--yes", "--json"], captured.io, {
        ...baseDependencies(),
        agentLink: link.operations,
      }),
    ).toBe(0);

    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({ linked: false });
    const store = await WalletStore.open(home, { secrets: testSecretStore(home) });
    expect(store.entry("main")?.link).toBeUndefined();
  });

  it("fails setup when the token response after approval is invalid", async () => {
    const home = await temporaryHome("vapi-setup-link-invalid-token-");
    const link = linkMocks();
    link.poll.mockRejectedValueOnce(
      new AgentLinkError("invalid_response", "The vAPI agent link response was invalid."),
    );
    const captured = captureIo();

    expect(
      await runCli(["setup", "--yes", "--json"], captured.io, {
        ...baseDependencies(),
        agentLink: link.operations,
      }),
    ).toBe(1);

    expect(JSON.parse(captured.stdout[0]!)).toEqual({
      error: "The vAPI agent link response was invalid.",
      exitCode: 1,
    });
    expect(await fileExists(join(home, "vault.json"))).toBe(true);
    expectNoSecretLeak(captured);
  });

  it("surfaces an HTTP-coded storage failure after device approval", async () => {
    const home = await temporaryHome("vapi-setup-link-storage-");
    const store = testSecretStore(home);
    const set = store.set.bind(store);
    store.set = async (name, value) => {
      if (name === agentSecretAccounts("main").tokens) throw new Error("Keychain refused a write");
      await set(name, value);
    };
    const captured = captureIo();

    expect(
      await runCli(["setup", "--yes", "--json"], captured.io, {
        ...baseDependencies(),
        agentLink: linkMocks().operations,
      }),
    ).toBe(1);
    expect(JSON.parse(captured.stdout[0]!)).toEqual({
      error: "The agent credentials could not be stored in the OS secret store.",
      exitCode: 1,
    });
    expect(await fileExists(join(home, "vault.json"))).toBe(true);
    expectNoSecretLeak(captured);
  });

  it.each(["access_denied", "expired_token"] as const)(
    "preserves the failure for a %s link error",
    async (code) => {
      await temporaryHome("vapi-setup-link-rejected-");
      const link = linkMocks();
      link.poll.mockRejectedValueOnce(new AgentLinkError(code, "Link was not approved"));
      const captured = captureIo();

      expect(
        await runCli(["setup", "--yes", "--json"], captured.io, {
          ...baseDependencies(),
          agentLink: link.operations,
        }),
      ).toBe(1);

      expect(captured.stdout).toHaveLength(1);
      expect(JSON.parse(captured.stdout[0]!)).toEqual({
        error: "Link was not approved",
        exitCode: 1,
      });
      expectNoSecretLeak(captured);
    },
  );

  it("reports and updates an enabled backup after explicit linking with --no-cloud-backup", async () => {
    const home = await temporaryHome("vapi-setup-cloud-json-");
    await testSecretStore(home).set(backupKeyAccount("test-device"), "stored-backup-key");
    const prompts = scriptedPrompts({});
    const uploadBackup = vi.fn(
      async () =>
        ({
          status: "uploaded",
          account: "main",
          bytes: 512,
          uploadedAt: "2026-09-29T10:11:12.345Z",
        }) as const,
    );
    const captured = captureIo();

    expect(
      await runCli(["setup", "--yes", "--json", "--no-cloud-backup"], captured.io, {
        ...baseDependencies(),
        interactive: true,
        prompts: prompts.prompts,
        cloudBackup: { uploadBackup },
        agentLink: linkMocks().operations,
        env: { VAPI_DEVICE: "test-device" },
      }),
    ).toBe(0);

    expect(captured.stdout).toHaveLength(1);
    expect(JSON.parse(captured.stdout[0]!)).toMatchObject({ cloudBackup: "on", linked: true });
    expect(captured.stderr.filter((line) => line === CLOUD_BACKUP_HINT)).toHaveLength(1);
    expect(prompts.prompted).toEqual([]);
    expect(uploadBackup).toHaveBeenCalledOnce();
    expectNoSecretLeak(captured);
  });
});

async function runCli(argv: string[], io: CliIo, dependencies: CliDependencies): Promise<number> {
  const home = process.env.VAPI_HOME;
  if (home === undefined) throw new Error("A setup test must set VAPI_HOME first.");
  const secrets = dependencies.secretStore ?? secretStores.get(home) ?? secretStoreStub();
  secretStores.set(home, secrets);
  return await runCliWithDependencies(argv, io, { ...dependencies, secretStore: secrets });
}

async function temporaryHome(prefix: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix));
  homes.push(home);
  process.env.VAPI_HOME = home;
  secretStores.set(home, secretStoreStub());
  return home;
}

function baseDependencies(fetchImpl: typeof fetch = zeroBalanceRpc()): CliDependencies {
  return {
    interactive: false,
    env: {},
    fetchImpl,
  };
}

function linkMocks(): {
  start: ReturnType<typeof vi.fn<typeof startDeviceLink>>;
  poll: ReturnType<typeof vi.fn<typeof pollDeviceLink>>;
  operations: NonNullable<CliDependencies["agentLink"]>;
} {
  const start = vi.fn<typeof startDeviceLink>(async () => START);
  const poll = vi.fn<typeof pollDeviceLink>(async () => RESULT);
  return { start, poll, operations: { startDeviceLink: start, pollDeviceLink: poll } };
}

function scriptedPrompts(answers: Record<string, string>): {
  prompts: CliPrompts;
  prompted: string[];
} {
  const prompted: string[] = [];
  const answer = async (prompt: string) => {
    prompted.push(prompt);
    const value = answers[prompt];
    if (value === undefined) throw new Error(`Unexpected prompt ${JSON.stringify(prompt)}.`);
    return value;
  };
  return { prompted, prompts: { secret: answer, line: answer } };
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

function brokenLinuxStore(): SecretStore {
  const fail = async () => {
    throw new KeystoreError("Cannot autolaunch D-Bus without X11 $DISPLAY");
  };
  return {
    available: true,
    platform: "linux",
    description: "the libsecret keyring",
    set: vi.fn(fail),
    get: vi.fn(fail),
    has: vi.fn(fail),
    remove: vi.fn(fail),
  };
}

function secretStoreStub(entries: Record<string, string> = {}): SecretStore {
  return {
    available: true,
    platform: "darwin",
    description: "the macOS Keychain",
    get: async (name) => entries[name],
    has: async (name) => entries[name] !== undefined,
    set: async (name, value) => {
      entries[name] = value;
    },
    remove: async (name) => {
      if (entries[name] === undefined) return false;
      delete entries[name];
      return true;
    },
  };
}

function testSecretStore(home: string): SecretStore {
  const store = secretStores.get(home);
  if (store === undefined) throw new Error(`No test secret store for ${home}.`);
  return store;
}

function zeroBalanceRpc(): typeof fetch {
  return rpcForUsdc(() => 0n);
}

function fundedVectorRpc(): typeof fetch {
  return rpcForUsdc((address) =>
    address.toLowerCase() === VECTOR_ADDRESS.toLowerCase() ? 1_000_000n : 0n,
  );
}

function rpcForUsdc(balance: (address: string) => bigint): typeof fetch {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/agents/self") return Response.json({});
    const request = JSON.parse(String(init?.body)) as {
      id: number;
      method: string;
      params?: Array<{ data?: string } | string>;
    };
    let result = "0x0";
    if (request.method === "eth_call") {
      const call = request.params?.[0];
      const data = typeof call === "object" && call !== null ? call.data : undefined;
      const address = data === undefined ? "" : `0x${data.slice(-40)}`;
      result = quantity(balance(address));
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
}

function quantity(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

async function requiredAddress(store: WalletStore, name: string): Promise<string> {
  const address = await store.readAddress(name);
  if (address === undefined) throw new Error(`No address for ${name}.`);
  return address;
}

function loginInstructions(name: string, address: string): string {
  return [
    "Link this agent to your vAPI account",
    "",
    `  Agent wallet  ${name}  ${shortAddress(address)}`,
    "  Code          BCDF-GHJK",
    `  Open          ${START.verificationUriComplete}`,
    "",
    "Sign in there with your own wallet and approve. Waiting…",
  ].join("\n");
}

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function expectNoSecretLeak(captured: { stdout: string[]; stderr: string[] }): void {
  const output = [...captured.stdout, ...captured.stderr].join("\n");
  expect(output).not.toContain(RECOVERY_PHRASE);
  expect(output).not.toMatch(/^\s*12\. [a-z]+$/mu);
  expect(output).not.toMatch(/0x[0-9a-fA-F]{64}/u);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
