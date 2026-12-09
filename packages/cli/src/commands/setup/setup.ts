import { rm } from "node:fs/promises";
import { join } from "node:path";

import {
  ARC_MAINNET_CAIP2,
  DEFAULT_WALLET_NAME,
  MAX_RESTORE_ACCOUNTS,
  activeAgentMarker,
  chooseSecretBackend,
  enableDefaultNetwork,
  getVapiPaths,
  isNetworkConfigured,
  loadConfig,
  loadOrCreateDeviceKey,
  migrateLegacyRegistryConfig,
  migrateLegacyVapiHome,
  osSecretStore,
  restoreVault,
  validateRecoveryPhrase,
  writeDefaultConfig,
  type VapiConfig,
} from "@vapi-network/core";

import {
  PRIVATE_KEY_ARGV_REFUSAL,
  accountsImportCommand,
  assertNoPrivateKeyFlag,
  secretPrompt,
} from "../wallet/index.js";
import { UsageError, parseArguments, parseInitNetworks } from "../../args.js";
import { baseUsdcBalanceReader } from "../../balance-reader.js";
import {
  getEnvironment,
  getLinePrompt,
  isInteractive,
  isStdinInteractive,
  readConfig,
  type CliDependencies,
  type CliIo,
} from "../../cli-context.js";
import { cloudBackupStatus } from "../wallet/index.js";
import { lookupWalletIdentity, runLoginFlow, shortAddress } from "../login/index.js";
import { fileExists } from "../../platform.js";
import { CUSTODY_NOTICE } from "../wallet/index.js";
import {
  SOLANA_VAULT_UNAVAILABLE,
  getSecretStore,
  openWalletStore,
  recordAudit,
  walletHeader,
} from "../../wallet-session.js";

const SETUP_ARGUMENT_ERROR = `vapi setup accepts --yes, --no-link, --import, --networks <base,arc>, --no-cloud-backup and --accounts <n> (1-${MAX_RESTORE_ACCOUNTS}). Type a recovery phrase at the hidden prompt.`;
const WALLET_CHOICE = "Create a new wallet, or restore one from a recovery phrase? [new/restore] ";
const LINK_CHOICE = "Link this wallet to your vAPI account? [Y/n] ";

type SetupResult = {
  vault: "created" | "restored" | "existing";
  account: string;
  address: string;
  linked: boolean;
  steps: string[];
  cloudBackup: "on" | "off";
  scannedAddresses?: number;
};

export async function setupCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  assertNoPrivateKeyFlag(argv);
  const importing = argv.includes("--import");
  let parsed;
  try {
    parsed = parseArguments(argv, {
      valueOptions: new Set(["--accounts", "--networks"]),
      booleanOptions: new Set(["--yes", "--no-link", "--import", "--no-cloud-backup"]),
      maximumPositionals: importing ? argv.length : 0,
    });
  } catch (error) {
    if (error instanceof UsageError) throw new UsageError(SETUP_ARGUMENT_ERROR);
    throw error;
  }
  if (parsed.positionals.length > 0) throw new UsageError(PRIVATE_KEY_ARGV_REFUSAL);
  const env = getEnvironment(dependencies);
  const interactive = !json && isInteractive(dependencies) && activeAgentMarker(env) === undefined;
  if (importing && !(interactive && isStdinInteractive(dependencies))) {
    throw new Error(
      "Importing a private key needs an interactive terminal. Run vapi setup --import.",
    );
  }
  const acceptDefaults = parsed.has("--yes");
  const networks = parseInitNetworks(parsed.one("--networks") ?? "base");
  if (networks.includes("solana")) throw new UsageError(SOLANA_VAULT_UNAVAILABLE);
  const accountCount = parseAccountCount(parsed.one("--accounts"));

  const paths = getVapiPaths();
  const vaultPath = join(paths.directory, "vault.json");
  const steps: string[] = [];
  const humanIo = json ? { stdout: io.stderr, stderr: io.stderr } : io;

  if (!process.env.VAPI_HOME?.trim()) {
    await migrateLegacyVapiHome({ targetDirectory: paths.directory, notice: io.stderr });
  }
  let configChanged = false;
  if (!(await fileExists(paths.config))) {
    await writeDefaultConfig(paths.config, process.env, { networks });
    configChanged = true;
  }
  if ((await migrateLegacyRegistryConfig(paths.config)).length > 0) {
    humanIo.stdout("Updated retired vAPI registry URLs in the local config.");
    configChanged = true;
  }
  if (
    networks.includes("arc") &&
    !isNetworkConfigured((await loadConfig(paths.config, {})).networks, ARC_MAINNET_CAIP2)
  ) {
    await enableDefaultNetwork("arc", paths.config);
    configChanged = true;
  }
  if (configChanged) steps.push("config");
  const config = await readConfig(paths.config, humanIo);
  // Check vault setup requirements before asking for a recovery phrase.
  // Device-key creation also uses this core chooser for any home without a pin.
  if (!(await fileExists(vaultPath))) {
    const os =
      dependencies.secretBackendProbe ??
      (dependencies.secretStore === undefined ? osSecretStore({ env }) : undefined);
    if (os !== undefined) {
      await chooseSecretBackend({ home: paths.directory, os, env });
    }
  }
  let store = await openWalletStore(dependencies);
  let vault: SetupResult["vault"] = "existing";
  let scannedAddresses: number | undefined;

  if (importing) {
    if ((await fileExists(vaultPath)) || store.names().length > 0) {
      throw new UsageError(
        "A vault already exists. Use vapi accounts import <name> to import another wallet.",
      );
    }
    await accountsImportCommand([DEFAULT_WALLET_NAME], false, humanIo, dependencies);
    await store.reload();
    vault = "created";
    steps.push("vault");
  } else if (!(await fileExists(vaultPath))) {
    if (interactive && !acceptDefaults && (await walletChoice(dependencies)) === "restore") {
      if (!isStdinInteractive(dependencies)) {
        throw new Error("Restoring needs a terminal to type the phrase.");
      }
      const restored = await restoreVaultFromPhrase(
        await secretPrompt(dependencies)("Recovery phrase: "),
        config,
        humanIo,
        dependencies,
        accountCount,
      );
      scannedAddresses = restored.scannedAddresses;
      store = await openWalletStore(dependencies);
      vault = "restored";
    } else {
      humanIo.stdout(CUSTODY_NOTICE);
      const created = await store.create(DEFAULT_WALLET_NAME, "");
      humanIo.stdout("Recovery phrase: run vapi backup yourself in a terminal to see it.");
      await recordAudit(dependencies, "wallet.create", { wallet: created.name });
      vault = "created";
    }
    steps.push("vault");
  }

  if (store.names().length === 0) {
    const created = await store.create(DEFAULT_WALLET_NAME, "");
    await recordAudit(dependencies, "wallet.create", { wallet: created.name });
    humanIo.stdout(`Account ${created.name} derived: ${created.account.address}`);
    steps.push("account");
  }

  const account = store.defaultName ?? store.names()[0];
  if (account === undefined) throw new Error("Setup did not create an account.");
  const address = await store.readAddress(account);
  if (address === undefined) throw new Error(`Setup could not read the address for ${account}.`);

  if (
    store.entry(account)?.link === undefined &&
    !parsed.has("--no-link") &&
    (acceptDefaults || (interactive && (await confirmLink(dependencies))))
  ) {
    await runLoginFlow(
      ["--account", account, "--label", account],
      json,
      json ? { stdout: () => undefined, stderr: io.stderr } : io,
      interactive ? dependencies : { ...dependencies, interactive: false },
      { allowUnavailableService: true },
    );
    await store.reload();
    if (store.entry(account)?.link !== undefined) steps.push("link");
  }

  const link = store.entry(account)?.link;
  const linked = link !== undefined;
  const accountOption =
    (env.VAPI_WALLET?.trim() || store.defaultName) === account ? "" : ` --account ${account}`;
  const loginHint = `Not linked. Run vapi login${accountOption} to link it to your vAPI account.`;
  const cloudBackup = await cloudBackupStatus(config, dependencies);
  humanIo.stdout("Encrypted cloud backup: run vapi backup --cloud.");
  if (json) {
    if (!linked) io.stderr(loginHint);
    io.stdout(
      JSON.stringify({
        vault,
        account,
        address,
        linked,
        steps,
        cloudBackup,
        ...(scannedAddresses === undefined ? {} : { scannedAddresses }),
      } satisfies SetupResult),
    );
    return;
  }

  io.stdout(walletHeader({ name: account, address }));
  if (link === undefined) {
    io.stdout(loginHint);
  } else {
    const identity = await lookupWalletIdentity(link.owner, dependencies, io);
    const name = identity?.ok ? identity.identity?.name : undefined;
    io.stdout(`Linked to ${shortAddress(link.owner)}${name === undefined ? "" : ` (${name})`}`);
  }
  io.stdout(`Fund it: vapi fund${accountOption}`);
  io.stdout('vapi search "weather"');
  io.stdout(`vapi router chat${accountOption} --model <id> "hello"`);
  io.stdout("vapi task search");
}

export async function restoreVaultFromPhrase(
  phrase: string,
  config: VapiConfig,
  io: CliIo,
  dependencies: CliDependencies,
  accountCount?: number,
): Promise<{ names: string[]; scannedAddresses: number }> {
  const paths = getVapiPaths();
  const validatedPhrase = validateRecoveryPhrase(phrase);
  const readBalance = baseUsdcBalanceReader(config, dependencies);
  const key = await loadOrCreateDeviceKey({ secrets: getSecretStore(dependencies) });
  let names: string[];
  let scannedAddresses = 0;
  try {
    const restored = await restoreVault({
      path: join(paths.directory, "vault.json"),
      key,
      phrase: validatedPhrase,
      probe: async (address) => (await readBalance(address)) > 0n,
      ...(accountCount === undefined ? {} : { accountCount }),
      onScanComplete: (count) => {
        scannedAddresses = count;
      },
      ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    });
    names = restored.accounts().map((account) => account.name);
    await rm(join(paths.directory, "wallets.json"), { force: true });
  } finally {
    key.fill(0);
  }
  await recordAudit(dependencies, "vault.restore", {
    ...(names[0] === undefined ? {} : { wallet: names[0] }),
    detail: `${names.length} account(s)`,
  });
  io.stdout(
    `Vault restored with ${names.length} account(s): ${names.join(", ")}. ${scannedAddresses} address(es) scanned.`,
  );
  return { names, scannedAddresses };
}

function parseAccountCount(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value)) {
    throw new UsageError(
      `--accounts must be a positive integer no greater than ${MAX_RESTORE_ACCOUNTS}.`,
    );
  }
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_RESTORE_ACCOUNTS) {
    throw new UsageError(
      `--accounts must be a positive integer no greater than ${MAX_RESTORE_ACCOUNTS}.`,
    );
  }
  return count;
}

async function walletChoice(dependencies: CliDependencies): Promise<"new" | "restore"> {
  const answer = await getLinePrompt(dependencies)(WALLET_CHOICE);
  const normalized = answer.trim().toLowerCase();
  if (normalized === "" || normalized === "new") return "new";
  if (normalized === "restore") return "restore";
  throw new UsageError("Choose new or restore.");
}

async function confirmLink(dependencies: CliDependencies): Promise<boolean> {
  const answer = await getLinePrompt(dependencies)(LINK_CHOICE);
  return ["", "y", "yes"].includes(answer.trim().toLowerCase());
}
