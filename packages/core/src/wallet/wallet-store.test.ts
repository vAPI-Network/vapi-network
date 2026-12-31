import * as fs from "node:fs/promises";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { readAgentProfile } from "../experimental/agent-profile.js";
import { holdInChild } from "../child-process.fixture.js";
import { readAuditLog } from "../audit.js";
import { __setAtomicFileTestHooks } from "../atomic-file.js";
import { withAccountMovementLock } from "../pay/account-movement-lock.js";
import { DEFAULT_CEILING_ATOMIC, DEFAULT_SPEND_CAPS, getVapiPaths } from "../config.js";
import { createFileSecretStore, fileSecretStore } from "./file-secret-store.js";
import {
  createKeystoreFromPrivateKey,
  createKeystoreWithPhrase,
  encryptPrivateKey,
  KeystoreError,
  unlockKeystore,
} from "./keystore.js";
import {
  __setReceiptTestHooks,
  appendReceipt,
  filterReceiptsByWallet,
  readReceipts,
  renameReceiptWallet,
  withReceiptJournalLock,
  type Receipt,
} from "../pay/receipts.js";
import { executeMovement } from "../pay/movement.js";
import type { SecretStore } from "./secret-store.js";
import { readSpendLedger, readSpendLedgerRows, reserveSpend } from "../pay/spend-policy.js";
import type { TransferArgs, TransferResult } from "../pay/transfer.js";
import { loadOrCreateDeviceKey, lockVault, protectVault, VAULT_KEY_ACCOUNT } from "./vault-key.js";
import * as vaultModule from "./vault.js";
import {
  assertWalletName,
  ceilingCapsJson,
  formatCeilingUsd,
  ROUTER_TOPUP_TIERS,
  spendCapsForWallet,
  VAULT_LOCKED_MESSAGE,
  walletEntrySchema,
  WalletStore,
  type AgentLink,
  type WalletStoreOptions,
} from "./wallet-store.js";

vi.mock("node:fs/promises", { spy: true });
const { rename: realRename } = await vi.importActual<typeof fs>("node:fs/promises");

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const PASSPHRASE = "correct horse battery staple";
const PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as Hex;
const LEGACY_ADDRESS = privateKeyToAccount(PRIVATE_KEY).address;
const TEST_PHRASE = "test test test test test test test test test test test junk";
const SLOW = 60_000;
const MOVEMENT_NONCE = `0x${"11".repeat(32)}`;
const { createVault, readVaultFileUnlocked } = vaultModule;

const temporaryDirectories: string[] = [];
const secretStores = new Map<string, SecretStore>();

afterEach(async () => {
  vi.unstubAllEnvs();
  __setAtomicFileTestHooks(undefined);
  __setReceiptTestHooks(undefined);
  delete process.env.VAPI_WALLET;
  const directories = temporaryDirectories.splice(0);
  for (const directory of directories) secretStores.delete(directory);
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function memoryStore(): SecretStore {
  const entries = new Map<string, string>();
  return {
    available: true,
    platform: "darwin",
    description: "a test store",
    async get(name) {
      return entries.get(name);
    },
    async has(name) {
      return entries.has(name);
    },
    async set(name, value) {
      entries.set(name, value);
    },
    async remove(name) {
      return entries.delete(name);
    },
  };
}

function secretsFor(home: string): SecretStore {
  const existing = secretStores.get(home);
  if (existing !== undefined) return existing;
  const created = memoryStore();
  secretStores.set(home, created);
  return created;
}

async function openStore(home: string, options: WalletStoreOptions = {}): Promise<WalletStore> {
  return await WalletStore.open(home, {
    secrets: secretsFor(home),
    resolvePassphrase: async () => PASSPHRASE,
    ...options,
  });
}

async function makeHome(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "vapi-wallet-store-"));
  temporaryDirectories.push(directory);
  return directory;
}

function holdRegistry(home: string) {
  return holdInChild(
    home,
    import.meta.dirname,
    `
    import { once } from "node:events";
    import { withFileLock } from "../atomic-file.ts";
    await withFileLock("wallets.json.lock", async () => {
      const done = once(process, "disconnect");
      process.send("locked");
      await done;
    }, { legacyStaleAfterMs: 30000 });
  `,
  );
}

describe.each(["rename", "profile"] as const)("concurrent %s publication", (operation) => {
  const cases = [1_000, 31_000].flatMap((age) => [
    { age, suspended: false },
    ...(process.platform === "win32" ? [] : [{ age, suspended: true }]),
  ]);
  it.each(cases)(
    "protects a $age ms registry lock (suspended: $suspended)",
    async ({ age, suspended }) => {
      const home = await makeHome();
      await secretsFor(home).set(VAULT_KEY_ACCOUNT, Buffer.alloc(32, 7).toString("base64"));
      const store = await openStore(home);
      const spendCaps = { perCallAtomic: "100000", perDayAtomic: "2000000" };
      const { account } = await store.create("main", { phrase: TEST_PHRASE, spendCaps });
      if (operation === "rename") {
        await store.setLink("main", {
          apiBase: "https://api.example.com",
          clientId: "agent_0xabc",
          label: "main",
          owner: "0x1234",
          scopes: ["mcp:call"],
          linkedAt: "2026-09-23T10:00:00.000Z",
        });
      }
      const holder = await holdInChild(
        home,
        import.meta.dirname,
        `
      import { once } from "node:events";
      import { WalletStore } from "./wallet-store.ts";
      import { VAULT_KEY_ACCOUNT } from "./vault-key.ts";
      import { writeAgentProfile } from "../experimental/agent-profile.ts";
      const secrets = {
        available: true,
        get: async name => name === VAULT_KEY_ACCOUNT ? Buffer.alloc(32,7).toString("base64") : undefined,
        set: async () => {},
        remove: async () => true,
      };
      const home = process.cwd();
      const store = await WalletStore.open(home,{secrets});
      const wait = async () => {
        const done = once(process,"disconnect");
        process.send("locked");
        await done;
      };
      if(${JSON.stringify(operation)} === "rename"){
        await store.rename("main","analyst",{secrets,beforeRename:wait});
      }else{
        await store.updateAccountLimits("main",()=>({}),async()=>{
          await wait();
          await writeAgentProfile(home,{
            version:1,name:"main",wallet:"main",model:"test",instructions:"",
            createdAt:new Date().toISOString(),maxPerTaskUsd:200,
          });
        });
      }
    `,
      );
      try {
        if (suspended) holder.child.kill("SIGSTOP");
        const past = new Date(Date.now() - age);
        await fs.utimes(store.registryPath + ".lock", past, past);
        const replace = async () => {
          await store.remove("main", { force: true, allowDefault: true });
          await store.create("main");
        };
        const change =
          operation === "rename"
            ? store.setSpendCaps("main", { ...spendCaps, perDayAtomic: "1000000" })
            : replace();
        await expect(change).rejects.toThrow("wallets.json.lock");
      } finally {
        if (suspended) holder.child.kill("SIGCONT");
        await holder.release();
      }
      await store.reload();
      const name = operation === "rename" ? "analyst" : "main";
      expect(await store.readAddress(name)).toBe(account.address);
      expect(store.entry(name)?.spendCaps).toEqual(spendCaps);
      if (operation === "profile")
        expect(await readAgentProfile(home, "main")).toMatchObject({
          wallet: name,
          maxPerTaskUsd: 200,
        });
    },
    15_000,
  );
});

describe("account registration", () => {
  const spendCaps = { perCallAtomic: "1", perDayAtomic: "2" };
  const options = { spendCaps, label: "strict" };
  const pending = (home: string) => join(home, "wallets", ".pending", "agent.json");

  it.each(["create", "import", "restore"] as const)(
    "%s waits for the registry before touching the key or trash",
    async (operation) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main", { phrase: TEST_PHRASE });
      if (operation === "restore") {
        await store.create("agent", options);
        await store.remove("agent", { force: true });
      }
      const vault = join(home, "vault.json");
      const before = await readFile(vault, "utf8");
      const trash = await store.listTrash();
      const holder = await holdRegistry(home);
      try {
        const changes = {
          create: () => store.create("agent", options),
          import: () => store.importKey("agent", PRIVATE_KEY, options),
          restore: () => store.restore("agent"),
        };
        await expect(changes[operation]()).rejects.toThrow("wallet registry lock");
        expect((await readFile(vault, "utf8")) === before).toBe(true);
        expect(await store.listTrash()).toEqual(trash);
        await expect(stat(pending(home))).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await holder.release();
      }
      expect((await openStore(home)).names()).toEqual(["main"]);
    },
    15_000,
  );

  it.each(["create", "import", "restore"] as const)(
    "replays %s after another process blocks publication, preserving limits and unrelated updates",
    async (operation) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main", { phrase: TEST_PHRASE });
      if (operation === "restore") {
        await store.create("agent", options);
        await store.setCeiling("agent", 9n);
        await store.remove("agent", { force: true });
      }
      const other = await openStore(home);
      let holder: Awaited<ReturnType<typeof holdRegistry>> | undefined;
      __setAtomicFileTestHooks({
        beforeLockAttempt: async (path) => {
          if (
            path !== store.registryPath + ".lock" ||
            holder ||
            !(await store.hasVaultAccount("agent"))
          )
            return;
          __setAtomicFileTestHooks(undefined);
          await other.setLabel("main", "saved during registration");
          holder = await holdRegistry(home);
        },
      });
      const changes = {
        create: () => store.create("agent", options),
        import: () => store.importKey("agent", PRIVATE_KEY, options),
        restore: () => store.restore("agent"),
      };
      try {
        await expect(changes[operation]()).rejects.toThrow(/next vapi command/iu);
        expect(holder).toBeDefined();
        const raw = await readFile(pending(home), "utf8");
        expect(raw).not.toContain(PRIVATE_KEY.slice(2));
        expect(raw).not.toContain(TEST_PHRASE);
        expect(raw).not.toContain('"key"');
        expect(JSON.parse(raw)).toMatchObject({ operation, name: "agent", entry: options });
        expect(await fileMode(pending(home))).toBe(0o600);
      } finally {
        await holder?.release();
      }
      const reopened = await openStore(home);
      expect(reopened.entry("main")?.label).toBe("saved during registration");
      expect(reopened.defaultName).toBe("main");
      expect(reopened.entry("agent")).toMatchObject(options);
      if (operation === "restore") expect(reopened.entry("agent")?.ceilingAtomic).toBe("9");
      expect(await reopened.listTrash()).toEqual([]);
      expect((await reopened.unlock("agent", "")).address).toBe(
        await reopened.readAddress("agent"),
      );
      expect((await readAuditLog(home)).some((line) => line.event === "wallet." + operation)).toBe(
        true,
      );
      await expect(stat(pending(home))).rejects.toMatchObject({ code: "ENOENT" });
    },
    15_000,
  );

  it(
    "keeps configured caps when the single-keystore migration is interrupted",
    async () => {
      const { home, paths } = await legacyHome({ spendCaps });
      const registry = join(home, "wallets.json.lock");
      let attempts = 0;
      __setAtomicFileTestHooks({
        beforeLockAttempt: (path) => {
          if (path === registry && ++attempts === 2) throw new Error("interrupted");
        },
      });
      await expect(openStore(home)).rejects.toThrow(/next vapi command/iu);
      __setAtomicFileTestHooks(undefined);
      await expect(stat(paths.keystore)).rejects.toMatchObject({ code: "ENOENT" });
      const reopened = await openStore(home);
      expect(reopened.entry("main")?.spendCaps).toEqual(spendCaps);
      expect((await reopened.unlock("main", "")).address).toBe(LEGACY_ADDRESS);
    },
    SLOW,
  );

  it(
    "does not lock the registry on normal starts with an unmigrated keystore",
    async () => {
      const { home } = await legacyHome({ spendCaps });
      const unresolved = { resolvePassphrase: async () => undefined };
      await openStore(home, unresolved);
      const holder = await holdRegistry(home);
      try {
        const reopened = await openStore(home, unresolved);
        expect(reopened.entry("main")?.spendCaps).toEqual(spendCaps);
        expect(await reopened.hasVaultAccount("main")).toBe(false);
      } finally {
        await holder.release();
      }
    },
    SLOW,
  );

  it("keeps an active registration private while opening and saving another account", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    const holder = await holdInChild(
      home,
      import.meta.dirname,
      `
      import {once} from "node:events";
      import {withFileLock,writeJsonAtomic} from "../atomic-file.ts";
      await withFileLock(".account-agent.lock",async()=>{
        await writeJsonAtomic("wallets/.pending/agent.json",{name:"agent",operation:"create",entry:{createdAt:new Date().toISOString(),spendCaps:{perCallAtomic:"1",perDayAtomic:"2"}}});
        const done=once(process,"disconnect");process.send("ready");await done;
      });
    `,
    );
    try {
      const reopened = await openStore(home);
      await reopened.setLabel("main", "unblocked");
      await expect(stat(pending(home))).resolves.toBeDefined();
    } finally {
      await holder.release();
    }
    expect((await openStore(home)).entry("main")?.label).toBe("unblocked");
    await expect(stat(pending(home))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it(
    "keeps an interrupted legacy restore and its limits together",
    async () => {
      const { home } = await legacyHome({ spendCaps });
      const store = await openStore(home, { resolvePassphrase: async () => undefined });
      await store.remove("main", { force: true, allowDefault: true });
      let attempts = 0;
      __setAtomicFileTestHooks({
        beforeLockAttempt: (path) => {
          if (path === store.registryPath + ".lock" && ++attempts === 2) throw new Error("blocked");
        },
      });
      await expect(store.restore("main")).rejects.toThrow(/next vapi command/iu);
      __setAtomicFileTestHooks(undefined);
      const recovered = await openStore(home);
      expect(recovered.entry("main")?.spendCaps).toEqual(spendCaps);
      expect((await recovered.unlock("main", "")).address).toBe(LEGACY_ADDRESS);
      expect(await recovered.listTrash()).toEqual([]);
    },
    SLOW,
  );

  it(
    "skips a busy legacy account and lets a different account save",
    async () => {
      const { home } = await legacyHome({ spendCaps });
      const unresolved = { resolvePassphrase: async () => undefined };
      const store = await openStore(home, unresolved);
      await store.create("other");
      const holder = await holdInChild(
        home,
        import.meta.dirname,
        `
      import {once} from "node:events";
      import {withFileLock} from "../atomic-file.ts";
      await withFileLock(".account-main.lock",async()=>{
        const done=once(process,"disconnect");process.send("ready");await done;
      });
    `,
      );
      try {
        const reopened = await openStore(home);
        await reopened.setLabel("other", "still available");
        expect(await reopened.hasVaultAccount("main")).toBe(false);
      } finally {
        await holder.release();
      }
      const migrated = await openStore(home);
      expect(migrated.entry("other")?.label).toBe("still available");
      expect(migrated.entry("main")?.spendCaps).toEqual(spendCaps);
      expect(await migrated.hasVaultAccount("main")).toBe(true);
    },
    SLOW,
  );

  it.each([false, true])(
    "discards an intent interrupted before saving a key (bound: %s)",
    async (bound) => {
      const home = await makeHome();
      const store = await openStore(home);
      const { entry } = await store.create("main", { phrase: TEST_PHRASE });
      await writeFile(
        pending(home),
        JSON.stringify({
          name: "agent",
          operation: "import",
          entry,
          ...(bound ? { address: LEGACY_ADDRESS, vaultCreatedAt: entry.createdAt } : {}),
        }),
      );
      expect((await openStore(home)).names()).toEqual(["main"]);
      await expect(stat(pending(home))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it(
    "keeps the original trash on a locked vault restore",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main", { phrase: TEST_PHRASE });
      await store.create("agent", options);
      const removed = await store.remove("agent", { force: true });
      await protectVault({
        path: join(home, "vault.json"),
        secrets: secretsFor(home),
        password: "test",
      });
      const locked = await openStore(home, { env: {} });
      await expect(locked.restore("agent")).rejects.toThrow(VAULT_LOCKED_MESSAGE);
      expect(await locked.listTrash()).toEqual([removed]);
      await expect(stat(pending(home))).rejects.toMatchObject({ code: "ENOENT" });
    },
    SLOW,
  );

  it("isolates a damaged record across starts without defaulting the affected account", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    const before = store.snapshot();
    await store.create("agent", options);
    await writeFile(store.registryPath, JSON.stringify(before));
    await mkdir(join(home, "wallets", ".pending"), { recursive: true });
    await writeFile(pending(home), "{");
    for (let i = 0; i < 2; i++) {
      const reopened = await openStore(home);
      expect(reopened.names()).toEqual(["main"]);
      await expect(reopened.create("agent")).rejects.toThrow(/agent.json/u);
      expect(await readFile(pending(home), "utf8")).toBe("{");
    }
  });

  it("does not reapply a completed intent over a later cap reduction", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("agent", { phrase: TEST_PHRASE });
    const account = (await readVaultFileUnlocked(join(home, "vault.json"))).accounts[0]!;
    await mkdir(join(home, "wallets", ".pending"), { recursive: true });
    await writeFile(
      pending(home),
      JSON.stringify({
        name: "agent",
        operation: "create",
        entry: store.entry("agent"),
        address: account.address,
        vaultCreatedAt: account.createdAt,
      }),
    );
    await store.setSpendCaps("agent", spendCaps);
    expect((await openStore(home)).entry("agent")?.spendCaps).toEqual(spendCaps);
    await expect(stat(pending(home))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("safe account removal", () => {
  const caps = { perCallAtomic: "17", perDayAtomic: "42" };
  const writeFailure = new Error("registry write failed");
  const undoFailure = new Error("vault undo failed");

  it("leaves the key and registry untouched when another process holds the registry", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    await store.importKey("agent", PRIVATE_KEY, { spendCaps: caps });
    const before = await readFile(join(home, "vault.json"), "utf8");
    const holder = await holdRegistry(home);
    try {
      await expect(store.remove("agent", { force: true })).rejects.toThrow("wallets.json.lock");
      expect((await readFile(join(home, "vault.json"), "utf8")) === before).toBe(true);
      expect(await store.listTrash()).toEqual([]);
    } finally {
      await holder.release();
    }
    const reopened = await openStore(home);
    expect(reopened.entry("agent")?.spendCaps).toEqual(caps);
    expect((await reopened.unlock("agent", "")).address).toBe(LEGACY_ADDRESS);
  }, 15_000);

  it.skipIf(process.platform === "win32")(
    "flushes the encrypted backup before dropping the key",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main", { phrase: TEST_PHRASE });
      await store.importKey("agent", PRIVATE_KEY);
      __setAtomicFileTestHooks({
        beforeDirectorySync: async (directory) => {
          if (directory === store.trashDirectory && (await store.listTrash()).length)
            throw writeFailure;
        },
      });
      await expect(store.remove("agent", { force: true })).rejects.toBe(writeFailure);
      expect((await store.unlock("agent", "")).address).toBe(LEGACY_ADDRESS);
      expect(await store.listTrash()).toEqual([]);
    },
  );

  it("rolls back when another process takes the registry before publication", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    await store.importKey("agent", PRIVATE_KEY, { spendCaps: caps });
    let holder: Awaited<ReturnType<typeof holdRegistry>> | undefined;
    let probes = 0;
    try {
      await expect(
        store.remove("agent", {
          balanceReader: async () => {
            if (++probes === 2) holder = await holdRegistry(home);
            return 0n;
          },
        }),
      ).rejects.toThrow("wallets.json.lock");
    } finally {
      await holder?.release();
    }
    expect((await store.unlock("agent", "")).address).toBe(LEGACY_ADDRESS);
    expect(await store.listTrash()).toEqual([]);
    expect((await openStore(home)).entry("agent")?.spendCaps).toEqual(caps);
  }, 15000);

  it("keeps an account selected during the balance check", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    await store.importKey("agent", PRIVATE_KEY);
    const other = await openStore(home);
    await expect(
      store.remove("agent", {
        balanceReader: async () => {
          await other.setDefault("agent");
          return 0n;
        },
      }),
    ).rejects.toThrow("default wallet");
    expect((await store.unlock("agent", "")).address).toBe(LEGACY_ADDRESS);
    expect((await openStore(home)).defaultName).toBe("agent");
  });

  it(
    "puts the legacy keystore back when publication fails",
    async () => {
      const { home } = await legacyHome({ spendCaps: caps });
      const store = await openStore(home, { resolvePassphrase: async () => undefined });
      using failed = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
        if (target === store.registryPath) throw writeFailure;
        await realRename(source, target);
      });
      await expect(store.remove("main", { force: true, allowDefault: true })).rejects.toBe(
        writeFailure,
      );
      failed.mockRestore();
      expect((await unlockKeystore(PASSPHRASE, store.pathFor("main"))).address).toBe(
        LEGACY_ADDRESS,
      );
      expect(await store.listTrash()).toEqual([]);
    },
    SLOW,
  );

  it("restores the key and removes staged trash after a registry write fails", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    await store.importKey("agent", PRIVATE_KEY, { spendCaps: caps });
    using failed = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (target === store.registryPath) throw writeFailure;
      await realRename(source, target);
    });
    await expect(store.remove("agent", { force: true })).rejects.toBe(writeFailure);
    failed.mockRestore();
    expect((await store.unlock("agent", "")).address).toBe(LEGACY_ADDRESS);
    expect(await store.listTrash()).toEqual([]);
    expect((await openStore(home)).entry("agent")?.spendCaps).toEqual(caps);
  });

  it("saves the latest limits on removal without locking out approvals during the vault step", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    await store.create("agent");
    const other = await openStore(home);
    let probes = 0;
    await store.remove("agent", {
      balanceReader: async () => {
        if (++probes === 2) {
          await other.setLabel("main", "saved");
          await other.setSpendCaps("agent", caps);
        }
        return 0n;
      },
    });
    expect(probes).toBe(2);
    expect((await store.restore("agent")).entry.spendCaps).toEqual(caps);
    expect(store.entry("main")?.label).toBe("saved");
  });

  it.each([false, true])(
    "replays default removal and repairs selection (home alias: %s)",
    async (useAlias) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main", { phrase: TEST_PHRASE, spendCaps: caps });
      await store.create("other");
      let registryFailed = false;
      using rename = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
        if (target === store.registryPath) {
          registryFailed = true;
          throw writeFailure;
        }
        if (registryFailed && target === join(home, "vault.json")) throw undoFailure;
        await realRename(source, target);
      });
      await expect(store.remove("main", { allowDefault: true, force: true })).rejects.toThrow(
        /next vapi command/iu,
      );
      rename.mockRestore();
      const alias = useAlias ? join(await makeHome(), "alias") : home;
      if (useAlias) await symlink(home, alias, process.platform === "win32" ? "junction" : "dir");
      const reopened = await openStore(alias, { secrets: secretsFor(home) });
      expect(reopened.has("main")).toBe(false);
      expect(reopened.resolve({ env: {} }).name).toBe("other");
      expect((await reopened.restore("main")).entry.spendCaps).toEqual(caps);
    },
  );

  it(
    "reinstates a migrated keystore on open when removal only undid the vault change",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main", { phrase: TEST_PHRASE });
      await store.importKey("agent", PRIVATE_KEY, { spendCaps: caps });
      const archived = join(home, "wallets.migrated", "agent.json");
      const legacy = store.pathFor("agent");
      await createKeystoreFromPrivateKey(PASSPHRASE, archived, { privateKey: PRIVATE_KEY });
      await mkdir(store.walletsDirectory, { recursive: true });
      await symlink(join("..", "wallets.migrated", "agent.json"), legacy);
      using rename = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
        if (target === store.registryPath) throw writeFailure;
        if (target === legacy) throw undoFailure;
        await realRename(source, target);
      });
      await expect(store.remove("agent", { force: true })).rejects.toThrow(/next vapi command/iu);
      rename.mockRestore();
      await expect(lstat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
      const reopened = await openStore(home);
      expect(reopened.entry("agent")?.spendCaps).toEqual(caps);
      expect((await unlockKeystore(PASSPHRASE, legacy)).address).toBe(LEGACY_ADDRESS);
      expect(await reopened.listTrash()).toEqual([]);
      expect(await readdir(join(home, "wallets", ".pending"))).toEqual([]);
    },
    SLOW,
  );

  it("keeps a replacement vault key if removal rollback cannot reinstate the original", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    const original = await store.importKey("agent", PRIVATE_KEY);
    const registry = await readFile(store.registryPath, "utf8");
    using rename = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (target === store.registryPath) throw writeFailure;
      await realRename(source, target);
    });
    const reinstate = vaultModule.reinstateVaultAccount;
    using replaced = vi
      .spyOn(vaultModule, "reinstateVaultAccount")
      .mockImplementationOnce(async (args) => {
        const vault = await vaultModule.openVault({ path: args.path, key: args.key });
        await vault.deriveAccount("agent");
        return await reinstate(args);
      });

    await expect(store.remove("agent", { force: true })).rejects.toThrow(/key is in trash/iu);
    expect(replaced).toHaveBeenCalledOnce();
    expect(rename).toHaveBeenCalled();
    const replacement = await store.readAddress("agent");
    expect(replacement).toMatch(/^0x/u);
    expect(replacement).not.toBe(original.account.address);

    const reopened = await openStore(home);
    expect(await reopened.readAddress("agent")).toBe(replacement);
    expect(await readFile(reopened.registryPath, "utf8")).toBe(registry);
    expect(await readdir(join(home, "wallets", ".pending"))).toEqual([]);
    expect(await reopened.listTrash()).toHaveLength(1);
    expect(await readAuditLog(home)).toEqual([]);
  });
});

describe("account limit publication", () => {
  it("does not publish an agent profile after removal has reserved the account", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    const other = await openStore(home);
    const publish = vi.fn(async () => {});
    let probes = 0;
    await store.remove("main", {
      allowDefault: true,
      balanceReader: async () => {
        if (++probes === 2)
          await expect(other.updateAccountLimits("main", () => ({}), publish)).rejects.toThrow(
            "unfinished change",
          );
        return 0n;
      },
    });
    expect(probes).toBe(2);
    expect(publish).not.toHaveBeenCalled();
  });

  it("rolls rename back if the account policy changes during vault access", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    const { account } = await store.create("main", { phrase: TEST_PHRASE });
    const other = await openStore(home);
    let checked = false;
    using rename = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (checked && target === join(home, "vault.json")) {
        checked = false;
        await other.updateTaskPolicy("main", () => ({ maxPerTaskUsd: 1 }));
      }
      await realRename(source, target);
    });
    await expect(
      store.rename("main", "analyst", {
        beforeRename: () => {
          checked = true;
        },
      }),
    ).rejects.toThrow("Task policy changed");
    expect(rename).toHaveBeenCalled();
    await store.reload();
    expect(await store.readAddress("main")).toBe(account.address);
    expect(store.entry("main")?.taskPolicy?.maxPerTaskUsd).toBe(1);
    expect(store.has("analyst")).toBe(false);
  });

  it("reports the limits still stored after the profile and rollback writes fail", async () => {
    const home = await makeHome();
    const caps = { perCallAtomic: "17", perDayAtomic: "42" };
    const writeFailure = new Error("registry write failed");
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    const taskPolicy = { maxPerTaskUsd: 2, approveAboveUsd: 1 };
    let publishingFailed = false;
    using rename = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (target === store.registryPath && publishingFailed) throw writeFailure;
      await realRename(source, target);
    });
    await expect(
      store.updateAccountLimits(
        "main",
        () => ({ spendCaps: caps, ceilingAtomic: 77n, taskPolicy }),
        async () => {
          publishingFailed = true;
          throw new Error("profile write failed");
        },
      ),
    ).rejects.toThrow(
      /profile write failed.*main.*17 atomic USDC per call.*42 atomic USDC per day.*77 atomic USDC ceiling.*2 USD per task.*approval above 1 USD/isu,
    );
    expect((await openStore(home)).entry("main")).toMatchObject({
      spendCaps: caps,
      ceilingAtomic: "77",
      taskPolicy,
    });
    expect(store.entry("main")).toEqual((await openStore(home)).entry("main"));
    expect(rename).toHaveBeenCalled();
  });
});

function pauseSigner() {
  const started = deferred();
  const resume = deferred();
  return {
    started: started.promise,
    resume: resume.resolve,
    wrap: (signer: vaultModule.Vault["signer"]) => async (name: string) => {
      started.resolve();
      await resume.promise;
      return await signer(name);
    },
  };
}

it("treats an Object.prototype name as absent until a wallet with that name exists", async () => {
  const home = await makeHome();
  const store = await openStore(home);

  // An empty registry: names() is [], so no name should be reported as present.
  expect(store.names()).toEqual([]);
  for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
    expect(store.entry(name)).toBeUndefined();
    expect(store.has(name)).toBe(false);
  }

  // The valid name must be creatable, not blocked as if it already existed.
  const created = await store.create("constructor", { phrase: TEST_PHRASE });
  expect(created.name).toBe("constructor");
  expect(store.names()).toEqual(["constructor"]);
  expect(store.entry("constructor")).toEqual(created.entry);

  const reopened = await openStore(home);
  expect(reopened.has("constructor")).toBe(true);
});

it("refuses an Object.prototype name on the registry write paths", async () => {
  const home = await makeHome();
  const store = await openStore(home);
  await store.create("main", { phrase: TEST_PHRASE });
  const refusal = "No wallet named constructor. This machine has: main.";

  await expect(store.setSpendCaps("constructor", DEFAULT_SPEND_CAPS)).rejects.toThrow(refusal);
  await expect(store.updateSpendCaps("constructor", (caps) => caps)).rejects.toThrow(refusal);
  await expect(store.setCeiling("constructor", 5n)).rejects.toThrow(refusal);
  await expect(store.claimCeilingSweepAttempt("constructor", new Date())).rejects.toThrow(refusal);
  await expect(store.updateCeilingSweepPending("constructor", () => undefined)).rejects.toThrow(
    refusal,
  );
  await expect(
    store.lowerProvisioningLimits("constructor", DEFAULT_SPEND_CAPS, 5n),
  ).rejects.toThrow(refusal);
  expect(Object.hasOwn(Object, "ceilingSweepAttemptedAt")).toBe(false);
  expect((await openStore(home)).names()).toEqual(["main"]);
});

it("opens the requested home's file-backed vault when VAPI_HOME points at another vault", async () => {
  const firstHome = await makeHome();
  const secondHome = await makeHome();
  const env = { VAPI_VAULT_PASSWORD: PASSPHRASE };
  for (const [index, home] of [firstHome, secondHome].entries()) {
    const path = join(home, "secrets.json");
    await createFileSecretStore({ path, env });
    await writeFile(join(home, "secret-store.json"), JSON.stringify({ v: 1, backend: "file" }));
    const secrets = fileSecretStore({ path, env });
    await secrets.set(VAULT_KEY_ACCOUNT, Buffer.alloc(32, index + 1).toString("base64"));
    const store = await WalletStore.open(home, { secrets, env });
    await store.create("main", { phrase: TEST_PHRASE });
  }
  vi.stubEnv("VAPI_HOME", firstHome);
  vi.stubEnv("VAPI_VAULT_PASSWORD", PASSPHRASE);
  const control = await WalletStore.open(secondHome, {
    secrets: fileSecretStore({ path: join(secondHome, "secrets.json"), env }),
    env,
  });
  const expected = await control.unlock("main", "");
  const store = await WalletStore.open(secondHome, { env });
  expect((await store.unlock("main", "")).address).toBe(expected.address);
});

async function writeUnfinishedMovement(
  home: string,
  from: string,
  to: string,
  leg: {
    status?: "planned" | "failed" | "cancelled";
    retryable?: boolean;
    restored?: true;
  } = {},
): Promise<void> {
  const directory = join(home, "movements");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "mv_walletref1.json"),
    `${JSON.stringify({
      v: 2,
      id: "mv_walletref1",
      reason: "send",
      from,
      network: "eip155:8453",
      createdAt: "2026-09-29T10:00:00.000Z",
      legs: [
        {
          from,
          to,
          amountUsd: "1.00",
          purpose: "send",
          nonce: MOVEMENT_NONCE,
          status: leg.status ?? "planned",
          ...(leg.retryable === undefined ? {} : { retryable: leg.retryable }),
          ...(leg.restored === undefined ? {} : { restored: leg.restored }),
        },
      ],
    })}\n`,
    { mode: 0o600 },
  );
}

/** A 0.2.x home: one keystore.json, one config.json, one receipts.jsonl. */
async function legacyHome(
  options: { spendCaps?: { perCallAtomic: string; perDayAtomic: string } } = {},
) {
  const home = await makeHome();
  const paths = getVapiPaths(home);
  const keystore = await encryptPrivateKey(PRIVATE_KEY, PASSPHRASE);
  await writeFile(paths.keystore, `${JSON.stringify(keystore, null, 2)}\n`, { mode: 0o600 });
  await writeFile(
    paths.config,
    `${JSON.stringify(
      {
        discoveryUrl: "https://api.vapinetwork.ai/api/call/services",
        networks: {},
        ...(options.spendCaps ? { spendCaps: options.spendCaps } : {}),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return { home, paths };
}

function receipt(id: string, wallet?: string): Receipt {
  return {
    id,
    timestamp: "2026-09-18T10:00:00.000Z",
    resourceUrl: "https://api.example.com/echo",
    ...(wallet === undefined ? {} : { wallet }),
  };
}

async function fileMode(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

async function temporaryFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory);
  return entries.filter((entry) => entry.endsWith(".tmp"));
}

describe("wallet layout migration", () => {
  it(
    "moves a 0.2.x keystore v2 into the vault and retires the symlink",
    async () => {
      const { home, paths } = await legacyHome({
        spendCaps: { perCallAtomic: "250000", perDayAtomic: "2500000" },
      });

      const store = await openStore(home);

      const mainPath = join(home, "wallets.migrated", "main.json");
      expect(await fileMode(mainPath)).toBe(0o600);
      expect(await fileMode(join(home, "wallets"))).toBe(0o700);
      await expect(lstat(paths.keystore)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fileMode(join(home, "vault.json"))).toBe(0o600);
      expect(await fileMode(join(home, "wallets.json"))).toBe(0o600);

      const registry = store.snapshot();
      expect(registry.version).toBe(1);
      expect(registry.default).toBe("main");
      expect(registry.wallets.main?.spendCaps).toEqual({
        perCallAtomic: "250000",
        perDayAtomic: "2500000",
      });
      expect(Date.parse(registry.wallets.main!.createdAt)).toBeGreaterThan(0);

      // The keystore contents were moved, never rewritten.
      const moved: unknown = JSON.parse(await readFile(mainPath, "utf8"));
      expect(Reflect.get(moved as object, "version")).toBe(2);
      expect(Reflect.get(moved as object, "address")).toBe(LEGACY_ADDRESS);

      expect(await readAuditLog(home)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "vault.migrate",
            wallet: "main",
            detail: LEGACY_ADDRESS,
          }),
        ]),
      );
      expect((await store.unlock("main", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);
      expect((await unlockKeystore(PASSPHRASE, store.resolve({ name: "main" }).path)).address).toBe(
        LEGACY_ADDRESS,
      );
      expect(await temporaryFiles(home)).toEqual([]);
    },
    SLOW,
  );

  it(
    "keeps the Solana account of a keystore v3 and is idempotent",
    async () => {
      const home = await makeHome();
      const paths = getVapiPaths(home);
      const created = await createKeystoreWithPhrase(PASSPHRASE, paths.keystore, {
        enableSolana: true,
      });

      const first = await openStore(home);
      const migration = await first.migrateLegacyLayout();
      const store = await openStore(home);

      expect(migration.moved).toBe(false);
      const [main] = await store.list();
      expect(main).toMatchObject({
        name: "main",
        isDefault: true,
        address: created.account.address,
        solanaAddress: created.account.solana?.address,
        keystoreVersion: 3,
        spendCaps: { ...DEFAULT_SPEND_CAPS },
      });
      await expect(lstat(paths.keystore)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(join(home, "wallets.migrated"))).toEqual(["main.json"]);
      const compatibilityPath = join(home, "wallets", "main.json");
      expect((await lstat(compatibilityPath)).isSymbolicLink()).toBe(true);
      expect(await readlink(compatibilityPath)).toBe(join("..", "wallets.migrated", "main.json"));
      expect((await unlockKeystore(PASSPHRASE, compatibilityPath)).solana?.address).toBe(
        created.account.solana?.address,
      );
    },
    SLOW,
  );

  it(
    "does nothing when keystore.json is already a symlink or absent",
    async () => {
      const empty = await makeHome();
      expect((await openStore(empty)).snapshot()).toEqual({ version: 1, wallets: {} });
      expect(await readdir(empty)).toEqual([]);

      const home = await makeHome();
      const paths = getVapiPaths(home);
      const store = await openStore(home);
      const created = await store.create("main");
      await symlink(join("wallets", "main.json"), paths.keystore);

      expect((await openStore(home)).snapshot().wallets.main?.createdAt).toBe(
        created.entry.createdAt,
      );
      expect((await lstat(paths.keystore)).isSymbolicLink()).toBe(true);
    },
    SLOW,
  );

  it(
    "treats legacy receipts without a wallet as main",
    async () => {
      const { home, paths } = await legacyHome();
      await appendReceipt(receipt("legacy-1"), paths.receipts);
      await appendReceipt(receipt("agent-1", "agent"), paths.receipts);

      await openStore(home);

      const rows = await readReceipts(paths.receipts);
      expect(filterReceiptsByWallet(rows, "main").map((row) => row.id)).toEqual(["legacy-1"]);
      expect(
        (await readReceipts(paths.receipts, { wallet: "agent" })).map((row) => row.id),
      ).toEqual(["agent-1"]);
    },
    SLOW,
  );

  it(
    "migrates a 0.5 keystore into the vault on first use",
    async () => {
      const home = await makeHome();
      const source = join(home, "wallets", "main.json");
      const spendCaps = { perCallAtomic: "123", perDayAtomic: "456" };
      const routerRefill = { belowUsd: 2.5, tierUsd: 5 as const };
      await createKeystoreFromPrivateKey(PASSPHRASE, source, { privateKey: PRIVATE_KEY });
      await writeFile(
        join(home, "wallets.json"),
        `${JSON.stringify({
          version: 1,
          default: "main",
          wallets: {
            main: {
              createdAt: "2026-09-28T12:00:00.000Z",
              spendCaps,
              routerRefill,
            },
          },
        })}\n`,
        { mode: 0o600 },
      );

      const passphrases = new Map([["main", PASSPHRASE]]);
      const store = await openStore(home, {
        resolvePassphrase: async (name) => passphrases.get(name),
      });

      expect(await store.list()).toEqual([
        expect.objectContaining({ name: "main", address: LEGACY_ADDRESS, spendCaps }),
      ]);
      expect(store.entry("main")).toMatchObject({ spendCaps, routerRefill });
      expect((await store.unlock("main", "anything")).address).toBe(LEGACY_ADDRESS);
      await expect(stat(join(home, "wallets.migrated", "main.json"))).resolves.toBeDefined();
      expect((await lstat(source)).isSymbolicLink()).toBe(true);
    },
    SLOW,
  );

  it(
    "leaves a keystore whose passphrase is unknown in place and migrates it when unlock receives the passphrase",
    async () => {
      const home = await makeHome();
      const source = join(home, "wallets", "agent.json");
      await createKeystoreFromPrivateKey(PASSPHRASE, source, { privateKey: PRIVATE_KEY });
      await writeFile(
        join(home, "wallets.json"),
        `${JSON.stringify({
          version: 1,
          default: "agent",
          wallets: {
            agent: {
              createdAt: "2026-09-28T12:00:00.000Z",
              spendCaps: DEFAULT_SPEND_CAPS,
            },
          },
        })}\n`,
        { mode: 0o600 },
      );

      const store = await openStore(home, { resolvePassphrase: async () => undefined });

      await expect(stat(source)).resolves.toBeDefined();
      expect(await store.list()).toEqual([
        expect.objectContaining({ name: "agent", address: LEGACY_ADDRESS }),
      ]);
      await expect(store.unlock("agent", "wrong")).rejects.toThrow(KeystoreError);
      expect((await store.unlock("agent", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);
      expect((await lstat(source)).isSymbolicLink()).toBe(true);
      await expect(stat(join(home, "wallets.migrated", "agent.json"))).resolves.toBeDefined();
      expect((await readVaultFileUnlocked(join(home, "vault.json"))).accounts).toEqual([
        expect.objectContaining({ name: "agent", address: LEGACY_ADDRESS }),
      ]);
    },
    SLOW,
  );

  it(
    "runs the migration only once",
    async () => {
      const home = await makeHome();
      const source = join(home, "wallets", "main.json");
      await createKeystoreFromPrivateKey(PASSPHRASE, source, { privateKey: PRIVATE_KEY });
      await writeFile(
        join(home, "wallets.json"),
        `${JSON.stringify({
          version: 1,
          default: "main",
          wallets: {
            main: {
              createdAt: "2026-09-28T12:00:00.000Z",
              spendCaps: DEFAULT_SPEND_CAPS,
            },
          },
        })}\n`,
        { mode: 0o600 },
      );
      const options = { resolvePassphrase: async () => PASSPHRASE };

      await openStore(home, options);
      await openStore(home, options);

      expect(
        (await readAuditLog(home)).filter((entry) => entry.event === "vault.migrate"),
      ).toHaveLength(1);
      expect(await readdir(join(home, "wallets.migrated"))).toEqual(["main.json"]);
    },
    SLOW,
  );
});

describe("wallet names", () => {
  it("accepts names that are safe as file names and rejects the rest", () => {
    expect(assertWalletName("main")).toBe("main");
    expect(assertWalletName("agent-claude-2")).toBe("agent-claude-2");
    expect(assertWalletName("a".repeat(32))).toHaveLength(32);

    for (const invalid of [".", "..", "a/b", "a\\b", "../escape", "wallets/main"]) {
      expect(() => assertWalletName(invalid)).toThrow(KeystoreError);
      expect(() => assertWalletName(invalid)).toThrow(/wallet name/i);
    }
    for (const invalid of ["", "Main", "-main", "main_2", "main.json", "a".repeat(33), "café"]) {
      expect(() => assertWalletName(invalid)).toThrow(KeystoreError);
    }
  });
});

describe("wallet selection", () => {
  it(
    "prefers an explicit name, then VAPI_WALLET, then the default",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("agent");

      expect(store.resolve().name).toBe("main");
      process.env.VAPI_WALLET = "agent";
      expect(store.resolve().name).toBe("agent");
      expect(store.resolve({ name: "main" }).name).toBe("main");
      delete process.env.VAPI_WALLET;
      expect(store.resolve({ env: { VAPI_WALLET: "agent" } }).name).toBe("agent");
      expect(store.resolve().path).toBe(join(home, "wallets", "main.json"));
    },
    SLOW,
  );

  it(
    "names the wallets that do exist when one does not",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");

      expect(() => store.resolve({ name: "agent" })).toThrow(/No wallet named agent.*main/s);
      expect(() => store.resolve({ name: "../escape" })).toThrow(KeystoreError);
    },
    SLOW,
  );

  it("asks for vapi init when there is no wallet at all", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    expect(() => store.resolve()).toThrow("No wallet yet. Run vapi setup.");
    expect(() => store.resolve({ name: "main" })).toThrow("No wallet yet. Run vapi setup.");
  });
});

describe("wallet store", () => {
  describe.each(["create", "importKey"] as const)("%s entry validation", (method) => {
    it.each([
      { reason: "non-string label", options: { label: null as unknown as string } },
      { reason: "long label", options: { label: "a".repeat(81) } },
      {
        reason: "invalid spend cap",
        options: { spendCaps: { ...DEFAULT_SPEND_CAPS, perCallAtomic: "-1" } },
      },
    ])("leaves the vault and registry unchanged on rejection ($reason)", async ({ options }) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main", { phrase: TEST_PHRASE });
      const snapshot = () =>
        Promise.all(["vault.json", "wallets.json"].map((file) => readFile(join(home, file))));
      const before = await snapshot();
      await expect(
        method === "create"
          ? store.create("new", options)
          : store.importKey("new", PRIVATE_KEY, options),
      ).rejects.toThrow();
      expect((await openStore(home)).has("new")).toBe(false);
      const after = await snapshot();
      expect(after.every((bytes, index) => bytes.equals(before[index]!))).toBe(true);
    });

    it("does not initialize a vault for an invalid first entry", async () => {
      const home = await makeHome();
      const store = await openStore(home);
      const options = { label: "a".repeat(81) };
      await expect(
        method === "create"
          ? store.create("first", { ...options, phrase: TEST_PHRASE })
          : store.importKey("first", PRIVATE_KEY, options),
      ).rejects.toThrow();
      await expect(stat(join(home, "vault.json"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("retires the cached key on registry refresh and clears it after both signer constructions finish", async () => {
    const home = await makeHome();
    const server = await openStore(home);
    await server.create("main", { phrase: TEST_PHRASE });
    await server.reload();
    const terminal = await openStore(home);
    await terminal.create("fresh");

    const first = pauseSigner();
    const second = pauseSigner();
    const openVault = vaultModule.openVault;
    using open = vi.spyOn(vaultModule, "openVault").mockImplementationOnce(async (args) => {
      const vault = await openVault(args);
      const signer = vault.signer.bind(vault);
      vi.spyOn(vault, "signer")
        .mockImplementationOnce(signer)
        .mockImplementationOnce(first.wrap(signer))
        .mockImplementationOnce(second.wrap(signer));
      return vault;
    });
    const signer = await server.unlock("main", "");
    const message = { message: "in-flight payment" };
    const signature = await signer.signMessage(message);
    const key = open.mock.calls[0]![0].key;
    const firstUnlock = server.unlock("main", "");
    await first.started;
    const secondUnlock = server.unlock("main", "");
    try {
      await second.started;
      await server.refreshRegistry();
      expect(key.every((byte) => byte === 0)).toBe(false);
      first.resume();
      await expect(firstUnlock).resolves.toMatchObject({ address: signer.address });
      expect(key.every((byte) => byte === 0)).toBe(false);
      second.resume();
      await expect(secondUnlock).resolves.toMatchObject({ address: signer.address });
      expect(key.every((byte) => byte === 0)).toBe(true);
    } finally {
      first.resume();
      second.resume();
      await Promise.allSettled([firstUnlock, secondUnlock]);
    }
    expect(server.has("fresh")).toBe(true);
    await expect(signer.signMessage(message)).resolves.toBe(signature);
    expect((await server.unlock("fresh", "")).address).not.toBe(signer.address);
    const idleKey = open.mock.lastCall![0].key;
    await server.reload();
    expect(idleKey.every((byte) => byte === 0)).toBe(true);
  });

  it("retires an entry replaced by a concurrent cache miss and clears each key after its own last user", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    const { account } = await store.create("main", { phrase: TEST_PHRASE });
    await store.reload();

    const pauseOpen = () => ({
      opened: deferred<Uint8Array>(),
      publish: deferred(),
      signer: pauseSigner(),
    });
    const first = pauseOpen();
    const second = pauseOpen();
    const openVault = vaultModule.openVault;
    using open = vi.spyOn(vaultModule, "openVault");
    for (const { opened, publish, signer } of [first, second]) {
      open.mockImplementationOnce(async (args) => {
        const vault = await openVault(args);
        vi.spyOn(vault, "signer").mockImplementationOnce(signer.wrap(vault.signer.bind(vault)));
        opened.resolve(args.key);
        await publish.promise;
        return vault;
      });
    }

    const firstUnlock = store.unlock("main", "");
    const firstKey = await first.opened.promise;
    const secondUnlock = store.unlock("main", "");
    try {
      const secondKey = await second.opened.promise;
      expect(firstKey === secondKey).toBe(false);
      first.publish.resolve();
      await first.signer.started;
      second.publish.resolve();
      await second.signer.started;
      expect(firstKey.every((byte) => byte === 0)).toBe(false);
      first.signer.resume();
      await expect(firstUnlock).resolves.toMatchObject({ address: account.address });
      expect(firstKey.every((byte) => byte === 0)).toBe(true);

      await store.reload();
      expect(secondKey.every((byte) => byte === 0)).toBe(false);
      second.signer.resume();
      await expect(secondUnlock).resolves.toMatchObject({ address: account.address });
      expect(secondKey.every((byte) => byte === 0)).toBe(true);
    } finally {
      for (const { publish, signer } of [first, second]) {
        publish.resolve();
        signer.resume();
      }
      await Promise.allSettled([firstUnlock, secondUnlock]);
    }
  });

  it("reports only accounts stored in the vault", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("vaulted", { phrase: TEST_PHRASE });
    await createKeystoreFromPrivateKey(PASSPHRASE, store.pathFor("legacy"), {
      privateKey: PRIVATE_KEY,
    });

    await expect(store.hasVaultAccount("vaulted")).resolves.toBe(true);
    await expect(store.hasVaultAccount("legacy")).resolves.toBe(false);
    await expect(store.hasVaultAccount("unknown")).resolves.toBe(false);
  });

  it("persists and clears Router refill settings while legacy entries still parse", async () => {
    const home = await makeHome();
    const legacyEntry = walletEntrySchema.parse({
      createdAt: "2026-09-19T12:00:00.000Z",
      spendCaps: { ...DEFAULT_SPEND_CAPS },
    });
    expect(legacyEntry).not.toHaveProperty("routerRefill");
    expect(ROUTER_TOPUP_TIERS).toEqual([1, 5, 20, 50]);

    await writeFile(
      join(home, "wallets.json"),
      `${JSON.stringify(
        { version: 1, default: "main", wallets: { main: legacyEntry } },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const store = await openStore(home);

    await expect(
      store.setRouterRefill("main", { belowUsd: 2.5, tierUsd: 5 }),
    ).resolves.toMatchObject({ routerRefill: { belowUsd: 2.5, tierUsd: 5 } });
    expect((await openStore(home)).entry("main")?.routerRefill).toEqual({
      belowUsd: 2.5,
      tierUsd: 5,
    });
    await expect(
      store.setRouterRefill("main", { belowUsd: 1, tierUsd: 3 as never }),
    ).rejects.toThrow();

    await expect(store.setRouterRefill("main", null)).resolves.not.toHaveProperty("routerRefill");
    expect((await openStore(home)).entry("main")).not.toHaveProperty("routerRefill");
  });

  it("parses entries without a link and persists link changes", async () => {
    const home = await makeHome();
    const entry = walletEntrySchema.parse({
      createdAt: "2026-09-19T12:00:00.000Z",
      spendCaps: { ...DEFAULT_SPEND_CAPS },
    });
    expect(entry).not.toHaveProperty("link");
    await writeFile(
      join(home, "wallets.json"),
      `${JSON.stringify({ version: 1, default: "main", wallets: { main: entry } }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const store = await openStore(home);
    const link: AgentLink = {
      apiBase: "https://api.vapinetwork.ai",
      clientId: "agent_0xabc",
      owner: "0x1234",
      label: "researcher",
      scopes: ["mcp:call", "router.use"],
      linkedAt: "2026-09-23T10:00:00.000Z",
      routerBaseUrl: "https://router.vapinetwork.ai",
    };

    expect((await store.setLink("main", link)).link).toEqual(link);
    expect((await openStore(home)).entry("main")?.link).toEqual(link);

    expect((await store.clearLink("main")).link).toBeUndefined();
    expect((await openStore(home)).entry("main")).not.toHaveProperty("link");
  });

  it("preserves concurrent link updates made by different store instances", async () => {
    const home = await makeHome();
    const entry = {
      createdAt: "2026-09-19T12:00:00.000Z",
      spendCaps: { ...DEFAULT_SPEND_CAPS },
    };
    await writeFile(
      join(home, "wallets.json"),
      `${JSON.stringify(
        { version: 1, default: "alpha", wallets: { alpha: entry, beta: entry } },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const first = await openStore(home);
    const second = await openStore(home);
    const link = (owner: `0x${string}`): AgentLink => ({
      apiBase: "https://api.vapinetwork.ai",
      clientId: `agent_${owner}`,
      owner,
      label: owner,
      scopes: ["mcp:call"],
      linkedAt: "2026-09-23T10:00:00.000Z",
    });

    await Promise.all([
      first.setLink("alpha", link("0x1111111111111111111111111111111111111111")),
      second.setLink("beta", link("0x2222222222222222222222222222222222222222")),
    ]);

    const reopened = await openStore(home);
    expect(reopened.entry("alpha")?.link?.owner).toBe("0x1111111111111111111111111111111111111111");
    expect(reopened.entry("beta")?.link?.owner).toBe("0x2222222222222222222222222222222222222222");
  });

  it("setSpendCaps rejects an unknown account and writes nothing", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    const registryPath = join(home, "wallets.json");
    const before = await readFile(registryPath);
    const beforeMtime = (await stat(registryPath)).mtimeMs;

    await expect(
      store.setSpendCaps("ghost", { perCallAtomic: "1000", perDayAtomic: "2000" }),
    ).rejects.toBeInstanceOf(KeystoreError);

    expect(await readFile(registryPath)).toEqual(before);
    expect((await stat(registryPath)).mtimeMs).toBe(beforeMtime);
  });

  it("reads an absent ceiling as 5 USDC without rewriting and stores off as null", async () => {
    const home = await makeHome();
    const registryPath = join(home, "wallets.json");
    const registry = {
      version: 1,
      default: "main",
      wallets: {
        main: {
          createdAt: "2026-09-19T12:00:00.000Z",
          spendCaps: { perCallAtomic: "100000", perDayAtomic: "2000000" },
        },
      },
    };
    await writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });
    const before = await readFile(registryPath, "utf8");

    const store = await openStore(home);
    expect(store.ceilingCaps("main")).toEqual({
      ceilingAtomic: DEFAULT_CEILING_ATOMIC,
      effectiveCeilingAtomic: DEFAULT_CEILING_ATOMIC,
    });
    expect(ceilingCapsJson(store.ceilingCaps("main"))).toEqual({ ceilingUsd: "5" });
    expect(formatCeilingUsd(5_250_000n)).toBe("5.25");
    expect(await readFile(registryPath, "utf8")).toBe(before);

    await expect(
      store.updateCeiling("main", (current) => {
        expect(current).toBe(DEFAULT_CEILING_ATOMIC);
        return 4_000_000n;
      }),
    ).resolves.toMatchObject({ ceilingAtomic: "4000000" });
    expect(store.ceilingCaps("main")).toEqual({
      ceilingAtomic: 4_000_000n,
      effectiveCeilingAtomic: 4_000_000n,
    });

    await expect(store.setCeiling("main", null)).resolves.toMatchObject({
      ceilingAtomic: null,
    });
    expect(store.ceilingCaps("main")).toEqual({
      ceilingAtomic: null,
      effectiveCeilingAtomic: null,
    });
    expect(ceilingCapsJson(store.ceilingCaps("main"))).toEqual({ ceilingUsd: "off" });
    expect(JSON.parse(await readFile(registryPath, "utf8"))).toMatchObject({
      wallets: { main: { ceilingAtomic: null } },
    });
  });

  it.each([
    ["zero", `0x${"0".repeat(64)}`],
    ["above the curve order", `0x${"f".repeat(64)}`],
  ])("rejects a private scalar %s before creating the vault", async (_label, key) => {
    const home = await makeHome();
    const store = await openStore(home);

    await expect(store.importKey("main", key)).rejects.toThrow(KeystoreError);
    await expect(stat(join(home, "vault.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(store.names()).toEqual([]);
    await expect(store.importKey("main", PRIVATE_KEY)).resolves.toMatchObject({
      account: { address: LEGACY_ADDRESS },
    });
  });

  it(
    "creates, imports, lists, unlocks and re-labels wallets",
    async () => {
      const home = await makeHome();
      const store = await openStore(home, {
        now: () => new Date("2026-09-19T12:00:00.000Z"),
      });

      const main = await store.create("main", { label: "Owner" });
      expect(main.recoveryPhrase.split(" ")).toHaveLength(12);
      expect(store.defaultName).toBe("main");
      expect(main.entry).toEqual({
        createdAt: "2026-09-19T12:00:00.000Z",
        label: "Owner",
        spendCaps: { ...DEFAULT_SPEND_CAPS },
        ceilingAtomic: DEFAULT_CEILING_ATOMIC.toString(),
      });

      const agent = await store.importKey("agent", PRIVATE_KEY, {
        spendCaps: { perCallAtomic: "1000", perDayAtomic: "5000" },
      });
      expect(agent.account.address).toBe(LEGACY_ADDRESS);
      expect(store.defaultName).toBe("main");

      const researcher = await store.create("researcher");
      expect(researcher.recoveryPhrase).toBe(main.recoveryPhrase);

      await expect(store.create("main")).rejects.toThrow(/already exists/);
      await expect(store.importKey("agent", PRIVATE_KEY)).rejects.toThrow(/already exists/);

      expect(await store.readAddress("agent")).toBe(LEGACY_ADDRESS);
      expect((await store.unlock("agent", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);

      expect((await store.list()).map((entry) => [entry.name, entry.isDefault])).toEqual([
        ["main", true],
        ["agent", false],
        ["researcher", false],
      ]);

      await store.setDefault("agent");
      expect(store.defaultName).toBe("agent");
      expect((await openStore(home)).defaultName).toBe("agent");

      expect(await store.setSpendCaps("agent", { perCallAtomic: "7", perDayAtomic: "9" })).toEqual({
        createdAt: "2026-09-19T12:00:00.000Z",
        spendCaps: { perCallAtomic: "7", perDayAtomic: "9" },
        ceilingAtomic: DEFAULT_CEILING_ATOMIC.toString(),
      });
      expect(await spendCapsForWallet(store, "agent")).toEqual({
        perCallAtomic: "7",
        perDayAtomic: "9",
      });
      await expect(
        store.setSpendCaps("agent", { perCallAtomic: "-1", perDayAtomic: "9" }),
      ).rejects.toThrow();

      expect((await store.setLabel("agent", "Claude")).label).toBe("Claude");
      expect((await store.setLabel("agent", undefined)).label).toBeUndefined();
      expect(store.entry("agent")?.label).toBeUndefined();

      expect(await fileMode(join(home, "wallets.json"))).toBe(0o600);
      expect(await fileMode(join(home, "vault.json"))).toBe(0o600);
      expect(await temporaryFiles(home)).toEqual([]);
      expect((await readVaultFileUnlocked(join(home, "vault.json"))).accounts).toMatchObject([
        { name: "main", kind: "derived", index: 0 },
        { name: "agent", kind: "imported", address: LEGACY_ADDRESS },
        { name: "researcher", kind: "derived", index: 1 },
      ]);
    },
    SLOW,
  );

  it(
    "refuses to sign with a protected vault that has no session",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      const created = await store.create("main");
      await protectVault({
        path: join(home, "vault.json"),
        secrets: secretsFor(home),
        password: "pw",
      });

      await expect(store.unlock("main", "x")).rejects.toMatchObject({
        name: "KeystoreError",
        message: VAULT_LOCKED_MESSAGE,
      });

      const locked = await openStore(home, { env: {} });
      expect(await locked.list()).toEqual([
        expect.objectContaining({ name: "main", address: created.account.address }),
      ]);
      await expect(locked.unlock("main", "x")).rejects.toMatchObject({
        name: "KeystoreError",
        message: VAULT_LOCKED_MESSAGE,
      });
      await expect(locked.create("agent")).rejects.toMatchObject({
        name: "KeystoreError",
        message: VAULT_LOCKED_MESSAGE,
      });

      const unlocked = await openStore(home, { env: { VAPI_VAULT_PASSWORD: "pw" } });
      expect((await unlocked.unlock("main", "x")).address).toBe(created.account.address);
      const sessionStore = await openStore(home, { env: {} });
      expect((await sessionStore.unlock("main", "x")).address).toBe(created.account.address);
      await lockVault({ secrets: secretsFor(home) });
      await expect(sessionStore.unlock("main", "x")).rejects.toMatchObject({
        name: "KeystoreError",
        message: VAULT_LOCKED_MESSAGE,
      });
    },
    SLOW,
  );

  it(
    "retires the protected vault on re-open while an earlier signer construction is still using it",
    async () => {
      const home = await makeHome();
      let now = new Date("2026-09-28T12:00:00.000Z");
      const initial = await openStore(home, { now: () => now });
      const created = await initial.create("main");
      await protectVault({
        path: join(home, "vault.json"),
        secrets: secretsFor(home),
        password: "pw",
      });
      const env: NodeJS.ProcessEnv = { VAPI_VAULT_PASSWORD: "pw" };
      const store = await openStore(home, { env, now: () => now });
      const paused = pauseSigner();
      const openVault = vaultModule.openVault;
      using open = vi.spyOn(vaultModule, "openVault").mockImplementationOnce(async (args) => {
        const vault = await openVault(args);
        vi.spyOn(vault, "signer").mockImplementationOnce(paused.wrap(vault.signer.bind(vault)));
        return vault;
      });
      const unlocking = store.unlock("main", "x");
      try {
        await paused.started;
        const key = open.mock.calls[0]![0].key;
        delete env.VAPI_VAULT_PASSWORD;
        now = new Date("2026-09-28T20:00:00.001Z");
        await expect(store.unlock("main", "x")).rejects.toMatchObject({
          name: "KeystoreError",
          message: VAULT_LOCKED_MESSAGE,
        });
        expect(key.every((byte) => byte === 0)).toBe(false);
        paused.resume();
        await expect(unlocking).resolves.toMatchObject({ address: created.account.address });
        expect(key.every((byte) => byte === 0)).toBe(true);
      } finally {
        paused.resume();
        await Promise.allSettled([unlocking]);
      }
    },
    SLOW,
  );

  it(
    "never writes a passphrase, phrase or private key to the audit log or the registry",
    async () => {
      const home = await makeHome();
      const source = join(home, "wallets", "migrated.json");
      await createKeystoreFromPrivateKey(PASSPHRASE, source, { privateKey: PRIVATE_KEY });
      await writeFile(
        join(home, "wallets.json"),
        `${JSON.stringify({
          version: 1,
          default: "migrated",
          wallets: {
            migrated: {
              createdAt: "2026-09-28T12:00:00.000Z",
              spendCaps: DEFAULT_SPEND_CAPS,
            },
          },
        })}\n`,
        { mode: 0o600 },
      );
      const store = await openStore(home);
      await store.create("main", { phrase: TEST_PHRASE });
      await store.importKey("agent", PRIVATE_KEY);

      const audit = await readFile(join(home, "audit.log"), "utf8");
      const registry = await readFile(join(home, "wallets.json"), "utf8");
      for (const contents of [audit, registry]) {
        expect(contents).not.toContain(PRIVATE_KEY.slice(2));
        expect(contents).not.toContain(PASSPHRASE);
        expect(contents).not.toMatch(/\b(?:[a-z]+ ){11}[a-z]+\b/u);
      }
      expect(audit).toContain(LEGACY_ADDRESS);
    },
    SLOW,
  );

  it(
    "registers a vault account the registry does not know",
    async () => {
      const home = await makeHome();
      const key = await loadOrCreateDeviceKey({ secrets: secretsFor(home) });
      const vault = await createVault({ path: join(home, "vault.json"), key });
      const ghost = await vault.deriveAccount("ghost");

      const store = await openStore(home);

      expect(store.names()).toContain("ghost");
      expect(store.entry("ghost")?.spendCaps).toEqual({ ...DEFAULT_SPEND_CAPS });
      expect(await store.list()).toEqual([
        expect.objectContaining({ name: "ghost", address: ghost.address }),
      ]);
      key.fill(0);
    },
    SLOW,
  );

  it.each([undefined, 0, 7.25, -1, Infinity, NaN])(
    "validates and persists the Router purchased baseline %s",
    async (baseline) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      const pending = {
        receiptId: "baseline-journal",
        status: "settled" as const,
        createdAt: "2026-11-07T10:00:00.000Z",
        tierUsd: 5 as const,
        link: {
          apiBase: "https://console.example",
          clientId: "client",
          owner: "0x1111111111111111111111111111111111111111" as const,
          label: "test",
          scopes: [],
          linkedAt: "2026-11-07T10:00:00.000Z",
        },
        ...(baseline === undefined ? {} : { baselinePurchasedUsd: baseline }),
      };
      if (baseline !== undefined && (!Number.isFinite(baseline) || baseline < 0)) {
        await expect(store.setRouterPendingPurchase("main", pending)).rejects.toThrow();
        expect((await openStore(home)).entry("main")?.routerPendingPurchase).toBeUndefined();
      } else {
        await store.setRouterPendingPurchase("main", pending);
        expect((await openStore(home)).entry("main")?.routerPendingPurchase).toEqual(pending);
      }
    },
  );

  it.each(["rename", "remove"] as const)(
    "refuses %s while a Router purchase is pending, then permits it after clearing",
    async (operation) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("agent");
      const stale = await openStore(home);
      const pending = {
        receiptId: "account-change-guard",
        status: "prepared" as const,
        createdAt: "2026-11-07T10:00:00.000Z",
        tierUsd: 5 as const,
        link: {
          apiBase: "https://console.example",
          clientId: "client",
          owner: "0x1111111111111111111111111111111111111111" as const,
          label: "test",
          scopes: [],
          linkedAt: "2026-11-07T10:00:00.000Z",
        },
      };
      await store.setRouterPendingPurchase("agent", pending);
      const evidencePath = join(home, "router-pending", "agent.json");
      const evidence = await readFile(evidencePath, "utf8");
      const change = () =>
        operation === "rename"
          ? stale.rename("agent", "renamed-agent")
          : stale.remove("agent", { force: true });
      await expect(change()).rejects.toThrow(/Router purchase.*vapi router clear-pending/iu);
      expect(await readFile(evidencePath, "utf8")).toBe(evidence);
      const reopened = await openStore(home);
      expect(reopened.has("agent")).toBe(true);
      expect(reopened.has("renamed-agent")).toBe(false);
      expect(
        (await readVaultFileUnlocked(join(home, "vault.json"))).accounts.some(
          (entry) => entry.name === "agent",
        ),
      ).toBe(true);
      await reopened.setRouterPendingPurchase("agent", null, pending.receiptId);
      await expect(change()).resolves.toMatchObject({
        name: operation === "rename" ? "renamed-agent" : "agent",
      });
    },
  );

  it.each(["rename", "remove"] as const)(
    "waits for the Router purchase lock before deciding whether to %s",
    async (operation) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("agent");
      const stale = await openStore(home);
      let attempted!: () => void;
      const attempting = new Promise<void>((resolve) => {
        attempted = resolve;
      });
      let changing: Promise<unknown> | undefined;
      await store.withRouterPurchaseLock("agent", async () => {
        __setAtomicFileTestHooks({
          beforeLockAttempt: (path) => {
            if (path === join(home, "router-pending", "agent.json.purchase.lock")) attempted();
          },
        });
        changing =
          operation === "rename"
            ? stale.rename("agent", "renamed-agent")
            : stale.remove("agent", { force: true });
        await attempting;
        await store.setRouterPendingPurchase("agent", {
          receiptId: "reserved-while-mutation-waits",
          status: "prepared",
          createdAt: "2026-11-07T10:00:00.000Z",
          tierUsd: 5,
          link: {
            apiBase: "https://console.example",
            clientId: "client",
            owner: "0x1111111111111111111111111111111111111111",
            label: "test",
            scopes: [],
            linkedAt: "2026-11-07T10:00:00.000Z",
          },
        });
      });
      await expect(changing).rejects.toThrow(/Router purchase.*vapi router clear-pending/iu);
      expect((await openStore(home)).entry("agent")?.routerPendingPurchase?.receiptId).toBe(
        "reserved-while-mutation-waits",
      );
    },
  );

  it(
    "renames the vault account, the registry entry and the receipts of a wallet",
    async () => {
      const home = await makeHome();
      const paths = getVapiPaths(home);
      const store = await openStore(home);
      await store.create("main");
      const agent = await store.importKey("agent", PRIVATE_KEY);
      await appendReceipt(receipt("legacy-1"), paths.receipts);
      await appendReceipt(receipt("agent-1"), paths.receipts, { wallet: "agent" });

      const renamed = await store.rename("agent", "agent-claude");

      expect(renamed.path).toBe(join(home, "wallets", "agent-claude.json"));
      expect(
        (await readVaultFileUnlocked(join(home, "vault.json"))).accounts
          .map((account) => account.name)
          .sort(),
      ).toEqual(["agent-claude", "main"]);
      expect(store.has("agent")).toBe(false);
      expect(store.entry("agent-claude")).toEqual(agent.entry);
      expect((await store.unlock("agent-claude", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);

      const rows = await readReceipts(paths.receipts);
      expect(rows.map((row) => [row.id, row.wallet])).toEqual([
        ["legacy-1", undefined],
        ["agent-1", "agent-claude"],
      ]);
      expect(await temporaryFiles(home)).toEqual([]);

      await expect(store.rename("agent-claude", "main")).rejects.toThrow(/already exists/);
      await expect(store.rename("main", "NOPE")).rejects.toThrow(KeystoreError);
    },
    SLOW,
  );

  it("completes a wallet rename when the receipt directory sync fails after replacement", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main");
    const paths = getVapiPaths(home);
    await appendReceipt(receipt("renamed-receipt", "main"), paths.receipts);
    let directorySyncs = 0;
    __setReceiptTestHooks({
      beforeSync: (target) => {
        if (target === home) {
          directorySyncs += 1;
          throw new Error("receipt directory sync failed");
        }
      },
    });

    await expect(store.rename("main", "research")).resolves.toMatchObject({ name: "research" });
    expect(directorySyncs).toBe(1);
    const reopened = await openStore(home);
    expect(reopened.has("main")).toBe(false);
    expect(reopened.has("research")).toBe(true);
    expect((await reopened.unlock("research", PASSPHRASE)).address).toBeDefined();
    expect(
      (await readVaultFileUnlocked(join(home, "vault.json"))).accounts.map(
        (account) => account.name,
      ),
    ).toEqual(["research"]);
    expect(await readReceipts(paths.receipts)).toMatchObject([
      { id: "renamed-receipt", wallet: "research" },
    ]);
    expect(await temporaryFiles(home)).toEqual([]);
  });

  it(
    "rolls back an account rename when the receipt journal stays busy",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("agent");
      const receiptsPath = getVapiPaths(home).receipts;
      await appendReceipt(receipt("agent-receipt", "agent"), receiptsPath);
      const competingStore = await openStore(home);

      await withReceiptJournalLock(receiptsPath, async () => {
        const renameAttempt = store.rename("agent", "renamed-agent");
        await new Promise((resolve) => setTimeout(resolve, 100));
        await competingStore.reload();
        const recreateAttempt = competingStore.create("agent");

        const [renameResult, recreateResult] = await Promise.allSettled([
          renameAttempt,
          recreateAttempt,
        ]);
        expect(renameResult).toMatchObject({
          status: "rejected",
          reason: { message: expect.stringMatching(/receipt journal is busy.*retry/i) },
        });
        expect(recreateResult).toMatchObject({
          status: "rejected",
          reason: { message: expect.stringMatching(/already exists|account agent is busy/i) },
        });
      });

      expect(store.has("agent")).toBe(true);
      expect(store.has("renamed-agent")).toBe(false);
      const reopened = await openStore(home);
      expect(reopened.has("agent")).toBe(true);
      expect(reopened.has("renamed-agent")).toBe(false);
      expect((await readVaultFileUnlocked(join(home, "vault.json"))).accounts).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "agent" })]),
      );
      await expect(readReceipts(receiptsPath, { wallet: "agent" })).resolves.toMatchObject([
        { id: "agent-receipt" },
      ]);
    },
    SLOW,
  );

  it(
    "does not let rename hide an authorization published after its reference check",
    async () => {
      const home = await makeHome();
      const entries = new Map<string, string>();
      let releaseRename!: () => void;
      const renameMayContinue = new Promise<void>((resolve) => {
        releaseRename = resolve;
      });
      let renamePaused!: () => void;
      const renameReachedSecretMigration = new Promise<void>((resolve) => {
        renamePaused = resolve;
      });
      let pauseRename = false;
      const secrets: SecretStore = {
        available: true,
        platform: "darwin",
        description: "a gated test store",
        async get(name) {
          if (pauseRename && name === "vapi.agent.renamed.tokens") {
            renamePaused();
            await renameMayContinue;
          }
          return entries.get(name);
        },
        async has(name) {
          return entries.has(name);
        },
        async set(name, value) {
          entries.set(name, value);
        },
        async remove(name) {
          return entries.delete(name);
        },
      };
      secretStores.set(home, secrets);
      const store = await openStore(home);
      await store.create("main");
      await store.create("sender");
      await store.create("recipient");
      await store.setLink("sender", {
        apiBase: "https://api.vapinetwork.ai",
        clientId: "rename-race",
        owner: "0x1111111111111111111111111111111111111111",
        label: "Owner",
        scopes: ["call"],
        linkedAt: "2026-09-29T10:00:00.000Z",
      });

      pauseRename = true;
      const renaming = store.rename("sender", "renamed", { secrets });
      await renameReachedSecretMigration;

      const transfers: TransferArgs[] = [];
      const transfer = async (args: TransferArgs): Promise<TransferResult> => {
        transfers.push(args);
        return {
          status: "unknown",
          from: args.from,
          to: "0x2222222222222222222222222222222222222222",
          toName: args.to,
          toKind: "account",
          amountUsd: String(args.amountUsd),
          amountAtomic: "1000000",
          network: "eip155:8453",
          txHash: null,
          nonce: args.nonce!,
          replayed: false,
        };
      };
      const movement = executeMovement(
        {
          reason: "distribute",
          from: "sender",
          network: "eip155:8453",
          legs: [{ to: "recipient", amountUsd: "1.00" }],
        },
        {
          home,
          store,
          secrets,
          apiBase: "https://api.vapinetwork.ai",
          transfer,
          addressReader: async (account) =>
            account === "recipient" ? "0x2222222222222222222222222222222222222222" : LEGACY_ADDRESS,
          randomId: () => "mv_rename_race1",
          randomNonce: () => `0x${"aa".repeat(32)}`,
          lockTimeoutMs: 50,
        },
      );
      await movement.catch(() => undefined);
      releaseRename();
      await renaming;

      await executeMovement(
        {
          reason: "distribute",
          from: "renamed",
          network: "eip155:8453",
          legs: [{ to: "recipient", amountUsd: "1.00" }],
        },
        {
          home,
          store,
          secrets,
          apiBase: "https://api.vapinetwork.ai",
          transfer,
          addressReader: async (account) =>
            account === "recipient" ? "0x2222222222222222222222222222222222222222" : LEGACY_ADDRESS,
          randomId: () => "mv_rename_race2",
          randomNonce: () => `0x${"bb".repeat(32)}`,
          lockTimeoutMs: 50,
        },
      );

      expect(transfers).toHaveLength(1);
    },
    SLOW,
  );

  it(
    "holds source, target, and removed account names behind movement locks",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("source");

      let releaseTarget!: () => void;
      const targetGate = new Promise<void>((resolve) => {
        releaseTarget = resolve;
      });
      let targetLocked!: () => void;
      const targetReady = new Promise<void>((resolve) => {
        targetLocked = resolve;
      });
      const targetLock = withAccountMovementLock(home, "renamed", undefined, async () => {
        targetLocked();
        await targetGate;
      });
      await targetReady;
      const renaming = store.rename("source", "renamed");
      await expect(
        Promise.race([
          renaming.then(() => "finished"),
          new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 50)),
        ]),
      ).resolves.toBe("waiting");
      releaseTarget();
      await targetLock;
      await expect(renaming).resolves.toMatchObject({ name: "renamed" });

      let releaseRemoved!: () => void;
      const removedGate = new Promise<void>((resolve) => {
        releaseRemoved = resolve;
      });
      let removedLocked!: () => void;
      const removedReady = new Promise<void>((resolve) => {
        removedLocked = resolve;
      });
      const removedLock = withAccountMovementLock(home, "renamed", undefined, async () => {
        removedLocked();
        await removedGate;
      });
      await removedReady;
      const removing = store.remove("renamed", { force: true });
      await expect(
        Promise.race([
          removing.then(() => "finished"),
          new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 50)),
        ]),
      ).resolves.toBe("waiting");
      releaseRemoved();
      await removedLock;
      await expect(removing).resolves.toMatchObject({ name: "renamed" });

      await store.create("busy");
      await withAccountMovementLock(home, "busy", undefined, async () => {
        await expect(store.remove("busy", { force: true })).rejects.toThrow(
          "Account busy is busy with another capital movement. Wait for it to finish, then retry vapi accounts remove busy.",
        );
      });
      expect(store.has("busy")).toBe(true);
    },
    SLOW,
  );

  it(
    "renames a migrated 0.2.x wallet inside the vault",
    async () => {
      const { home, paths } = await legacyHome();
      const store = await openStore(home);

      await store.rename("main", "owner");

      expect((await store.unlock("owner", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);
      await expect(lstat(paths.keystore)).rejects.toMatchObject({ code: "ENOENT" });
    },
    SLOW,
  );

  it(
    "refuses to remove the default wallet or a funded one, and restores from the trash",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.importKey("agent", PRIVATE_KEY, { label: "Claude" });
      const entry = store.entry("agent");

      await expect(store.remove("main")).rejects.toThrow(
        "Wallet main is the default wallet. Choose another default first with vapi accounts use <name>.",
      );
      await expect(
        store.remove("agent", { balanceReader: async () => 2_500_000n }),
      ).rejects.toThrow(/still holds 2500000 atomic USDC/);
      expect(store.has("agent")).toBe(true);

      const removed = await store.remove("agent", {
        force: true,
        balanceReader: async () => 2_500_000n,
      });

      expect(store.has("agent")).toBe(false);
      expect(removed.path.startsWith(join(home, "wallets", ".trash"))).toBe(true);
      expect(await fileMode(removed.path)).toBe(0o600);
      expect(
        (await readVaultFileUnlocked(join(home, "vault.json"))).accounts.map(
          (account) => account.name,
        ),
      ).toEqual(["main"]);
      expect((await readdir(join(home, "wallets", ".trash"))).sort()).toEqual(
        [
          `agent-${removed.removedAt.replace(/:/gu, "-")}.json`,
          `agent-${removed.removedAt.replace(/:/gu, "-")}.entry.json`,
        ].sort(),
      );
      expect((await store.listTrash()).map((item) => item.name)).toEqual(["agent"]);
      await expect(store.unlock("agent", PASSPHRASE)).rejects.toThrow(/No wallet named agent/);

      const restored = await store.restore("agent");

      expect(restored.entry).toEqual(entry);
      expect((await store.unlock("agent", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);
      expect(await store.listTrash()).toEqual([]);
      await expect(store.restore("agent")).rejects.toThrow(/already exists/);
      await expect(store.restore("ghost")).rejects.toThrow(/No removed wallet named ghost/);

      const unfunded = await store.remove("agent", { balanceReader: async () => 0n });
      expect(unfunded.entry).toEqual(entry);
      expect(await temporaryFiles(join(home, "wallets", ".trash"))).toEqual([]);
    },
    SLOW,
  );

  it(
    "writes portable trash filenames and still restores the legacy colon form",
    async () => {
      const home = await makeHome();
      const now = new Date("2026-12-31T02:59:41.613Z");
      const store = await openStore(home, { now: () => now });
      await store.create("main");
      await store.importKey("agent", PRIVATE_KEY);

      const removed = await store.remove("agent", { force: true });

      expect(removed.removedAt).toBe(now.toISOString());
      expect(basename(removed.path)).toBe("agent-2026-12-31T02-59-41.613Z.json");
      expect(basename(removed.path)).not.toContain(":");
      expect(await store.listTrash()).toEqual([
        expect.objectContaining({ name: "agent", removedAt: now.toISOString() }),
      ]);

      const trashDirectory = join(home, "wallets", ".trash");
      const legacyName = `agent-${now.toISOString()}.json`;
      await realRename(removed.path, join(trashDirectory, legacyName));
      await realRename(
        join(trashDirectory, basename(removed.path).replace(/\.json$/u, ".entry.json")),
        join(trashDirectory, legacyName.replace(/\.json$/u, ".entry.json")),
      );

      expect(await store.listTrash()).toEqual([
        expect.objectContaining({ name: "agent", removedAt: now.toISOString() }),
      ]);
      await expect(store.restore("agent")).resolves.toMatchObject({ name: "agent" });
      expect((await store.unlock("agent", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);
      expect(await store.listTrash()).toEqual([]);
    },
    SLOW,
  );

  it("keeps the vault key of an in-flight vault change when the same store reloads concurrently", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main");
    await store.create("agent");

    const removed = await store.remove("agent", {
      balanceReader: async () => {
        await store.reload();
        return 0n;
      },
    });

    expect(removed.name).toBe("agent");
    expect(store.has("agent")).toBe(false);
    expect((await store.unlock("main", PASSPHRASE)).address).toMatch(/^0x/u);
  });

  it("restores an account when the store reloads just after vault acquisition", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main", { phrase: TEST_PHRASE });
    await store.importKey("agent", PRIVATE_KEY);
    await store.remove("agent", { force: true });

    const internals = store as unknown as {
      withVault: <T>(
        options: { create: false; missingMessage: string },
        use: (opened: { key: Uint8Array }) => Promise<T>,
      ) => Promise<T>;
    };
    const withVault = internals.withVault.bind(store);
    using lease = vi.spyOn(internals, "withVault").mockImplementationOnce(
      async (options, use) =>
        await withVault(options, async (opened) => {
          await store.reload();
          return await use(opened);
        }),
    );

    await expect(store.restore("agent")).resolves.toMatchObject({ name: "agent" });
    expect(lease).toHaveBeenCalledOnce();
    expect((await store.unlock("agent", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);
    expect(await store.listTrash()).toEqual([]);
  });

  it("keeps the restore key until reinstatement finishes after a reload", async () => {
    const home = await makeHome();
    const store = await openStore(home);
    await store.create("main");
    const { account } = await store.create("agent");
    await store.remove("agent", { force: true });
    await store.reload();

    const reinstateVaultAccount = vaultModule.reinstateVaultAccount;
    using reinstate = vi
      .spyOn(vaultModule, "reinstateVaultAccount")
      .mockImplementationOnce(async (args) => {
        await store.reload();
        return await reinstateVaultAccount(args);
      });

    await expect(store.restore("agent")).resolves.toMatchObject({ name: "agent" });
    expect(reinstate.mock.calls[0]![0].key.every((byte) => byte === 0)).toBe(true);
    expect((await store.unlock("agent", PASSPHRASE)).address).toBe(account.address);
  });

  it(
    "refuses removal while a swarm or unfinished movement references the account",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("swarm-account");
      await store.create("movement-account");
      await mkdir(join(home, "swarms"), { recursive: true });
      await writeFile(
        join(home, "swarms", "team.json"),
        `${JSON.stringify({
          name: "team",
          treasury: { account: "main" },
          members: [{ account: "swarm-account" }],
        })}\n`,
      );
      await writeUnfinishedMovement(home, "movement-account", "recipient");

      await expect(store.remove("swarm-account", { force: true })).rejects.toThrow(
        /swarm-account.*swarm team/i,
      );
      await expect(store.remove("movement-account", { force: true })).rejects.toThrow(
        /movement-account.*unfinished movement mv_walletref1/i,
      );
      expect(store.has("swarm-account")).toBe(true);
      expect(store.has("movement-account")).toBe(true);
    },
    SLOW,
  );

  it(
    "refuses renaming to a name reserved by a swarm or unfinished movement",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("swarm-source");
      await store.create("movement-source");
      await mkdir(join(home, "swarms"), { recursive: true });
      await writeFile(
        join(home, "swarms", "team.json"),
        `${JSON.stringify({
          name: "team",
          treasury: { account: "main" },
          members: [{ account: "reserved-swarm" }],
        })}\n`,
      );
      await writeUnfinishedMovement(home, "main", "reserved-movement");

      await expect(store.rename("swarm-source", "reserved-swarm")).rejects.toThrow(
        /reserved-swarm.*swarm team/i,
      );
      await expect(store.rename("movement-source", "reserved-movement")).rejects.toThrow(
        /reserved-movement.*unfinished movement mv_walletref1/i,
      );
      expect(store.has("swarm-source")).toBe(true);
      expect(store.has("movement-source")).toBe(true);
    },
    SLOW,
  );

  it(
    "allows remove and rename for a terminal unsigned failed leg",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("remove-sender");
      await store.create("rename-recipient");
      await store.create("rename-sender");
      await store.create("remove-recipient");
      await writeUnfinishedMovement(home, "remove-sender", "rename-recipient", {
        status: "failed",
        retryable: false,
      });

      await store.remove("remove-sender", { force: true });
      await store.rename("rename-recipient", "renamed-recipient");

      await writeUnfinishedMovement(home, "rename-sender", "remove-recipient", {
        status: "failed",
        retryable: false,
      });
      await store.rename("rename-sender", "renamed-sender");
      await store.remove("remove-recipient", { force: true });

      expect(store.has("remove-sender")).toBe(false);
      expect(store.has("renamed-recipient")).toBe(true);
      expect(store.has("renamed-sender")).toBe(true);
      expect(store.has("remove-recipient")).toBe(false);
    },
    SLOW,
  );

  it(
    "refuses remove and rename for a failed leg with a signed journal entry",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      const sender = await store.create("signed-sender");
      const recipient = await store.create("signed-recipient");
      await writeUnfinishedMovement(home, "signed-sender", "signed-recipient", {
        status: "failed",
        retryable: false,
      });
      await appendReceipt(
        {
          id: "wallet-store-signed-transfer",
          timestamp: "2026-09-29T10:00:01.000Z",
          kind: "transfer",
          wallet: "signed-sender",
          resourceUrl: "https://api.vapinetwork.ai/api/accounts/transfer",
          payer: sender.account.address,
          transfer: {
            to: recipient.account.address,
            toName: "signed-recipient",
            toKind: "account",
            amountAtomic: "1000000",
            network: "eip155:8453",
            nonce: MOVEMENT_NONCE,
            status: "failed",
            txHash: null,
            replayed: false,
            request: {
              authorization: {
                from: sender.account.address,
                to: recipient.account.address,
                value: "1000000",
                validAfter: "0",
                validBefore: "1790697600",
                nonce: MOVEMENT_NONCE,
              },
              signature: "0x12",
            },
          },
        },
        getVapiPaths(home).receipts,
      );

      await expect(store.remove("signed-sender", { force: true })).rejects.toThrow(
        /signed-sender.*unfinished movement mv_walletref1/i,
      );
      await expect(store.rename("signed-recipient", "renamed-recipient")).rejects.toThrow(
        /signed-recipient.*unfinished movement mv_walletref1/i,
      );
      expect(store.has("signed-sender")).toBe(true);
      expect(store.has("signed-recipient")).toBe(true);
    },
    SLOW,
  );

  it(
    "refuses remove and rename for both accounts in a restored nonretryable failed leg",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("restored-sender");
      await store.create("restored-recipient");
      await writeUnfinishedMovement(home, "restored-sender", "restored-recipient", {
        status: "failed",
        retryable: false,
        restored: true,
      });

      for (const change of [
        () => store.remove("restored-sender", { force: true }),
        () => store.rename("restored-sender", "renamed-sender"),
        () => store.remove("restored-recipient", { force: true }),
        () => store.rename("restored-recipient", "renamed-recipient"),
      ]) {
        await expect(change()).rejects.toThrow(/unfinished movement mv_walletref1/i);
      }
    },
    SLOW,
  );

  it.each(["remove", "rename"] as const)(
    "refuses to %s a completed sender while another sender keeps the movement unfinished",
    async (operation) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("coordinator");
      await store.create("alpha");
      await store.create("bravo");
      const directory = join(home, "movements");
      const movementPath = join(directory, "mv_multisender.json");
      await mkdir(directory, { recursive: true });
      const movement = {
        v: 2,
        id: "mv_multisender",
        reason: "rebalance",
        from: "coordinator",
        network: "eip155:8453",
        createdAt: "2026-09-29T10:00:00.000Z",
        legs: [
          {
            from: "alpha",
            to: "recipient-a",
            amountUsd: "1.00",
            purpose: "send",
            nonce: `0x${"22".repeat(32)}`,
            status: "sent",
          },
          {
            from: "bravo",
            to: "recipient-b",
            amountUsd: "1.00",
            purpose: "send",
            nonce: `0x${"33".repeat(32)}`,
            status: "planned",
          },
        ],
      };
      await writeFile(movementPath, `${JSON.stringify(movement, null, 2)}\n`, { mode: 0o600 });

      const changeAlpha = async () => {
        if (operation === "remove") return await store.remove("alpha", { force: true });
        return await store.rename("alpha", "renamed-alpha");
      };
      await expect(changeAlpha()).rejects.toThrow(/alpha.*unfinished movement mv_multisender/i);
      await expect(store.rename("coordinator", "renamed-coordinator")).rejects.toThrow(
        /coordinator.*unfinished movement mv_multisender/i,
      );

      movement.legs[1]!.status = "sent";
      await writeFile(movementPath, `${JSON.stringify(movement, null, 2)}\n`, { mode: 0o600 });
      await expect(changeAlpha()).resolves.toBeDefined();
      await expect(store.rename("coordinator", "renamed-coordinator")).resolves.toBeDefined();
    },
    SLOW,
  );

  it.each(["remove", "rename"] as const)(
    "allows %s for a replacement account after its leg is cancelled",
    async (operation) => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("sender");
      await store.create("replacement");
      await writeUnfinishedMovement(home, "sender", "replacement", { status: "cancelled" });

      if (operation === "remove") {
        await expect(store.remove("replacement", { force: true })).resolves.toBeDefined();
        expect(store.has("replacement")).toBe(false);
      } else {
        await expect(store.rename("replacement", "renamed-replacement")).resolves.toBeDefined();
        expect(store.has("renamed-replacement")).toBe(true);
      }
    },
    SLOW,
  );

  it(
    "refuses remove and rename while a retryable failed legacy leg references the names",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      await store.create("sender");
      await store.create("recipient");
      await store.create("spare");
      await writeUnfinishedMovement(home, "sender", "recipient", {
        status: "failed",
        retryable: true,
      });

      await expect(store.remove("recipient", { force: true })).rejects.toThrow(
        /recipient.*unfinished movement mv_walletref1/i,
      );
      await expect(store.rename("sender", "renamed-sender")).rejects.toThrow(
        /sender.*unfinished movement mv_walletref1/i,
      );
      await writeUnfinishedMovement(home, "sender", "retired-recipient", {
        status: "failed",
        retryable: true,
      });
      await expect(store.rename("spare", "retired-recipient")).rejects.toThrow(
        /retired-recipient.*unfinished movement mv_walletref1/i,
      );
      expect(store.has("recipient")).toBe(true);
      expect(store.has("sender")).toBe(true);
      expect(store.has("spare")).toBe(true);
    },
    SLOW,
  );

  it(
    "keeps a vault account when writing its trash backup fails",
    async () => {
      const home = await makeHome();
      const now = new Date("2026-09-28T12:00:00.000Z");
      const store = await openStore(home, { now: () => now });
      await store.create("main");
      await store.importKey("agent", PRIVATE_KEY);
      const blockedPath = join(
        home,
        "wallets",
        ".trash",
        `agent-${now.toISOString().replace(/:/gu, "-")}.json`,
      );
      await mkdir(blockedPath, { recursive: true });

      await expect(store.remove("agent", { force: true })).rejects.toBeDefined();

      expect(store.has("agent")).toBe(true);
      expect((await store.unlock("agent", PASSPHRASE)).address).toBe(LEGACY_ADDRESS);
      expect(
        (await readVaultFileUnlocked(join(home, "vault.json"))).accounts.map(
          (account) => account.name,
        ),
      ).toEqual(["main", "agent"]);
    },
    SLOW,
  );

  it(
    "does not reuse a removed derivation index before restoring the account",
    async () => {
      const home = await makeHome();
      const store = await openStore(home);
      await store.create("main");
      const agent = await store.create("agent");
      const vaultPath = join(home, "vault.json");
      const legacyVault = JSON.parse(await readFile(vaultPath, "utf8")) as Record<string, unknown>;
      delete legacyVault.nextDerivedIndex;
      await writeFile(vaultPath, `${JSON.stringify(legacyVault, null, 2)}\n`, { mode: 0o600 });

      await store.remove("agent", { force: true });
      await store.create("other");
      await expect(store.restore("agent")).resolves.toMatchObject({ name: "agent" });

      expect((await store.unlock("agent", PASSPHRASE)).address).toBe(agent.account.address);
      expect((await readVaultFileUnlocked(vaultPath)).accounts).toEqual([
        expect.objectContaining({ name: "main", kind: "derived", index: 0 }),
        expect.objectContaining({ name: "other", kind: "derived", index: 2 }),
        expect.objectContaining({ name: "agent", kind: "derived", index: 1 }),
      ]);
    },
    SLOW,
  );

  it(
    "falls back to the legacy config caps when a home has no registry",
    async () => {
      const { home } = await legacyHome({
        spendCaps: { perCallAtomic: "11", perDayAtomic: "22" },
      });
      const opened = await openStore(home);
      expect(await spendCapsForWallet(opened, "main")).toEqual({
        perCallAtomic: "11",
        perDayAtomic: "22",
      });
      expect(await spendCapsForWallet(opened, "unknown")).toEqual({
        perCallAtomic: "11",
        perDayAtomic: "22",
      });
      const emptyHome = await makeHome();
      expect(await spendCapsForWallet(await openStore(emptyHome))).toEqual({
        ...DEFAULT_SPEND_CAPS,
      });
    },
    SLOW,
  );
});

describe("per-wallet spend ledger", () => {
  it("keeps each wallet's daily total apart and counts legacy rows as main", async () => {
    const home = await makeHome();
    const ledgerPath = getVapiPaths(home).ledger;
    const caps = { perCallAtomic: "10", perDayAtomic: "15" };
    const now = new Date("2026-09-19T08:00:00.000Z");

    await writeFile(ledgerPath, `${JSON.stringify({ date: "2026-09-19", spentAtomic: "10" })}\n`, {
      mode: 0o600,
    });
    expect(await readSpendLedger(ledgerPath, now)).toEqual({
      date: "2026-09-19",
      spentAtomic: "10",
    });
    expect(await readSpendLedger(ledgerPath, now, "agent")).toEqual({
      date: "2026-09-19",
      spentAtomic: "0",
    });

    // The legacy row is main's, so main is nearly out of allowance ...
    await expect(reserveSpend(10n, caps, { ledgerPath, now })).rejects.toMatchObject({
      code: "per_day_cap_exceeded",
    });
    // ... while a second wallet starts its own day at zero.
    expect(await reserveSpend(10n, caps, { ledgerPath, now, wallet: "agent" })).toEqual({
      date: "2026-09-19",
      spentAtomic: "10",
    });
    expect(await reserveSpend(5n, caps, { ledgerPath, now })).toEqual({
      date: "2026-09-19",
      spentAtomic: "15",
    });

    expect(await readSpendLedgerRows(ledgerPath, now)).toEqual([
      { date: "2026-09-19", spentAtomic: "10", wallet: "agent" },
      { date: "2026-09-19", spentAtomic: "15", wallet: "main" },
    ]);
    expect(await readSpendLedgerRows(ledgerPath, new Date("2026-09-20T08:00:00.000Z"))).toEqual([]);
    expect(await fileMode(ledgerPath)).toBe(0o600);
    expect(await temporaryFiles(home)).toEqual([]);
  });

  it("writes a single main wallet in the shape 0.2.x reads", async () => {
    const home = await makeHome();
    const ledgerPath = getVapiPaths(home).ledger;
    const now = new Date("2026-09-19T08:00:00.000Z");

    await reserveSpend(3n, { perCallAtomic: "10", perDayAtomic: "15" }, { ledgerPath, now });

    expect(JSON.parse(await readFile(ledgerPath, "utf8"))).toEqual({
      date: "2026-09-19",
      spentAtomic: "3",
    });
  });
});

describe("receipts per wallet", () => {
  it("rewrites only the rows of the renamed wallet", async () => {
    const home = await makeHome();
    const path = getVapiPaths(home).receipts;
    await appendReceipt(receipt("legacy-1"), path);
    await appendReceipt(receipt("agent-1"), path, { wallet: "agent" });
    await appendReceipt(receipt("owner-1"), path, { wallet: "owner" });
    const before = await readFile(path, "utf8");

    expect(await renameReceiptWallet("agent", "agent-claude", path)).toBe(1);

    const lines = (await readFile(path, "utf8")).split("\n");
    expect(lines[0]).toBe(before.split("\n")[0]);
    expect(lines[2]).toBe(before.split("\n")[2]);
    expect(await fileMode(path)).toBe(0o600);
    expect(await temporaryFiles(home)).toEqual([]);

    // A rename of main also claims the rows that predate named wallets.
    expect(await renameReceiptWallet("main", "owner-2", path)).toBe(1);
    expect((await readReceipts(path, { wallet: "owner-2" })).map((row) => row.id)).toEqual([
      "legacy-1",
    ]);
    expect(await renameReceiptWallet("ghost", "other", path)).toBe(0);
    expect(await renameReceiptWallet("ghost", "other", join(home, "missing.jsonl"))).toBe(0);
  });

  it("keeps the wallet a receipt already names", async () => {
    const home = await makeHome();
    const path = getVapiPaths(home).receipts;
    await appendReceipt(receipt("agent-1", "agent"), path, { wallet: "main" });
    expect((await readReceipts(path))[0]?.wallet).toBe("agent");
    await expect(appendReceipt(receipt("bad", "NOPE"), path)).rejects.toThrow();
  });
});
