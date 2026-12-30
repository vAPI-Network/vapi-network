import { homedir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_WALLET_NAME,
  KeystoreError,
  WalletStore,
  askDocs,
  assertWalletName,
  createPublicFetch,
  readDocs,
  getVapiPaths,
  loadConfig,
  readAgentProfile,
  resolvePassphrase,
  registryUrlFromDiscovery,
  searchDocs,
  secretStore as createSecretStore,
  spendCapsForWallet,
  staleStoredPassphraseMessage,
  sweepAboveCeiling,
  type AgentRouterUsage,
  type ChatRequest,
  type ChatResult,
  type DocsAskResponse,
  type DocsReadResponse,
  type DocsSearchResponse,
  type MarketplaceHit,
  type RouterPurchaseResult,
  type RouterModel,
  type ResolvedWallet,
  type SecretStore,
  type VapiConfig,
  type VapiPaymentAccount,
} from "@vapi-network/core";
import {
  buyRouterBalance,
  listRouterModels,
  routerChat,
  routerCredentials,
  routerUsage,
  stakeStatus,
  type RouterClientDeps,
  type RouterTopupTier,
  type StakeStatus,
} from "@vapi-network/core/router-client";
import { agentLinkWarning } from "@vapi-network/core/agent-link";
import {
  callService,
  createAgentRunDeps,
  payWithLinkCheck,
  inspectService,
  readWalletStatus,
  runAgent,
  searchMarketplace,
  type CallToolInput,
  type CallToolResult,
  type InspectToolResult,
  type RunAgentDeps,
  type RunAgentResult,
  type WalletLinkStatus,
  registeredAgentProfileSchema,
} from "@vapi-network/mcp";

import { createVapiTasks, type VapiTasks } from "./tasks.js";

const ACCOUNT_NOT_LINKED =
  "Not linked. Run vapi login on this machine, or set VAPI_HOME to a linked home.";
let warnedWalletOption = false;

export type VapiClientOptions = {
  /** Account name. Defaults to VAPI_WALLET, then the vault default. Pass a viem/VapiPaymentAccount object instead to sign with an injected server account. */
  account?: string | VapiPaymentAccount;
  /** @deprecated Use `account`; removed in the next major release. */
  wallet?: string;
  /** Local state directory. Defaults to VAPI_HOME or ~/.vapi. */
  home?: string;
  /** Used only without account, VAPI_KEYSTORE_PASSWORD, or a keychain entry. */
  passphrase?: string;
  fetch?: typeof fetch;
  /** Test or embedded-runtime override for the OS secret store. */
  secretStore?: SecretStore;
  /** Test or embedded-runtime override for VAPI_HOME, VAPI_WALLET, and passphrase lookup. */
  env?: NodeJS.ProcessEnv;
};

export type VapiClient = {
  wallet: Pick<WalletLinkStatus, "name" | "address" | "owner"> & {
    status(): Promise<WalletLinkStatus>;
  };
  call: {
    search(
      query: string,
      opts?: { network?: string; includeUnverified?: boolean },
    ): Promise<MarketplaceHit[]>;
    inspect(ref: string): Promise<InspectToolResult>;
    pay(input: CallToolInput): Promise<CallToolResult>;
  };
  tasks: VapiTasks;
  router: {
    models(): Promise<RouterModel[]>;
    usage(): Promise<AgentRouterUsage>;
    buy(usd: RouterTopupTier): Promise<RouterPurchaseResult>;
    chat(req: ChatRequest): Promise<ChatResult>;
    /**
     * Base URL and key for any OpenAI-compatible framework. The key stays in
     * your process. Use this in your own code. Do not pass it into a model prompt.
     */
    openai(): Promise<{ baseURL: string; apiKey: string }>;
  };
  stake: {
    /** Read-only. Staking and unstaking happen on the website at `stakeUrl`. */
    status(): Promise<StakeStatus>;
  };
  agent: {
    run(
      profileName: string,
      task: string,
      opts?: { approve?: RunAgentDeps["approve"]; onEvent?: RunAgentDeps["onEvent"] },
    ): Promise<RunAgentResult>;
  };
  docs: {
    search(query: string, opts?: { limit?: number }): Promise<DocsSearchResponse>;
    read(pageUrlOrPath: string): Promise<DocsReadResponse>;
    ask(question: string): Promise<DocsAskResponse>;
  };
};

/** A wallet-bound SDK facade over vAPI Call, Tasks, Router, Stake and local agents. */
export async function createVapiClient(options: VapiClientOptions = {}): Promise<VapiClient> {
  if (options.wallet !== undefined) warnWalletOption();
  const env = options.env ?? process.env;
  const home = options.home ?? (env.VAPI_HOME?.trim() || join(homedir(), ".vapi"));
  const paths = getVapiPaths(home);
  const requestedName = typeof options.account === "string" ? options.account : options.wallet;
  const injected = typeof options.account === "object" ? options.account : undefined;
  const secrets = options.secretStore ?? createSecretStore({ home });
  const [config, wallets] = await Promise.all([
    loadConfig(paths.config, env),
    WalletStore.open(paths.directory, { secrets, env }),
  ]);
  const fetchImpl =
    options.fetch ??
    createPublicFetch({ allowPrivateNetwork: config.allowPrivateNetwork ?? false });
  const docs = docsNamespace(fetchImpl, env);
  if (injected === undefined && requestedName === undefined && wallets.names().length === 0) {
    return docsOnlyClient(docs);
  }
  const selected =
    injected === undefined
      ? wallets.resolve({
          ...(requestedName === undefined ? {} : { name: requestedName }),
          env,
        })
      : injectedAccountWallet(wallets, config, requestedName, env);
  const storedAddress = injected?.address ?? (await wallets.readAddress(selected.name));
  if (storedAddress === undefined || !/^0x[0-9a-fA-F]{40}$/u.test(storedAddress)) {
    throw new KeystoreError(
      `Wallet ${selected.name} records no address. Its keystore at ${selected.path} is missing or unreadable.`,
    );
  }
  const address = storedAddress as `0x${string}`;

  let accountPromise: Promise<VapiPaymentAccount> | undefined;

  const account = async (): Promise<VapiPaymentAccount> => {
    if (injected !== undefined) return injected;
    try {
      if (accountPromise !== undefined && !env.VAPI_VAULT_PASSWORD?.trim()) {
        await wallets.assertSigningAuthority(selected.name);
      }
      accountPromise ??= unlockOnce();
      return await accountPromise;
    } catch (error) {
      accountPromise = undefined;
      throw error;
    }
  };

  const unlockOnce = async (): Promise<VapiPaymentAccount> => {
    if (await wallets.hasVaultAccount(selected.name)) {
      return await wallets.unlock(selected.name, "");
    }
    const supplied = options.passphrase;
    const resolved = await resolvePassphrase(selected.name, {
      env,
      store: secrets,
      interactive: supplied !== undefined,
      ...(supplied === undefined ? {} : { prompt: async () => supplied }),
    });
    try {
      return await wallets.unlock(selected.name, resolved.passphrase);
    } catch (error) {
      if (resolved.source !== "secret-store" || !(error instanceof KeystoreError)) throw error;
      throw new KeystoreError(staleStoredPassphraseMessage(selected.name, secrets), {
        cause: error,
      });
    }
  };

  const linkCheck = async () =>
    await agentLinkWarning({
      secrets,
      wallets,
      wallet: selected.name,
      ...(injected === undefined ? {} : { payer: injected.address }),
      fetchImpl,
    });
  const requireAccountLink = async (): Promise<void> => {
    if (injected === undefined) return;
    await wallets.reload();
    if (wallets.entry(selected.name)?.link === undefined) throw new Error(ACCOUNT_NOT_LINKED);
  };

  const currentSpendCaps = async () => {
    await wallets.reload();
    return await spendCapsForWallet(wallets, selected.name);
  };

  const ceilingSweep = () => ({
    account: selected.name,
    auditHome: home,
    run: async (signal: AbortSignal) =>
      await sweepAboveCeiling({
        store: wallets,
        secrets,
        apiBase:
          selected.entry.link?.apiBase ??
          registryUrlFromDiscovery(config.marketplaceDiscoveryUrl, env),
        account: selected.name,
        config,
        signal,
        fetchImpl,
        unlock: async () => await account(),
      }),
  });

  const deps: RouterClientDeps = {
    secrets,
    wallets,
    wallet: selected.name,
    fetchImpl,
    refill: {
      account,
      config,
      caps: currentSpendCaps,
      paths: { ledgerPath: paths.ledger, receiptsPath: paths.receipts },
    },
  };

  return {
    wallet: {
      name: selected.name,
      address,
      owner: selected.entry.link?.owner ?? null,
      async status() {
        return await readWalletStatus({
          wallets,
          wallet: selected.name,
          config,
          secrets,
          env,
          ...(injected === undefined ? {} : { address: injected.address }),
          ...(options.fetch === undefined ? {} : { fetchImpl: options.fetch }),
        });
      },
    },
    call: {
      async search(query, searchOptions = {}) {
        const page = await searchMarketplace(
          {
            query,
            ...(searchOptions.network === undefined ? {} : { network: searchOptions.network }),
            ...(searchOptions.includeUnverified === undefined
              ? {}
              : { includeUnverified: searchOptions.includeUnverified }),
          },
          config,
          options.fetch,
          { searchesPath: paths.searches },
        );
        return page.items;
      },
      async inspect(ref) {
        return await inspectService({ id: ref }, config, options.fetch);
      },
      async pay(input) {
        return await payWithLinkCheck(
          async () =>
            await callService({
              input,
              account: await account(),
              config,
              wallet: selected.name,
              spendCaps: await currentSpendCaps(),
              ledgerPath: paths.ledger,
              receiptsPath: paths.receipts,
              ...(options.fetch === undefined ? {} : { fetchImpl: options.fetch }),
              ceilingSweep: ceilingSweep(),
            }),
          linkCheck,
        );
      },
    },
    tasks: createVapiTasks({
      wallets,
      wallet: selected.name,
      address,
      config,
      secrets,
      env,
      paths,
      fetchImpl,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      account,
      requireAccountLink,
      currentSpendCaps,
      injected: injected !== undefined,
    }),
    router: {
      async models() {
        await requireAccountLink();
        return await listRouterModels({
          apiBase: registryUrlFromDiscovery(config.marketplaceDiscoveryUrl, env),
          fetchImpl,
        });
      },
      async usage() {
        await requireAccountLink();
        return await routerUsage(deps);
      },
      async buy(usd) {
        await requireAccountLink();
        return await buyRouterBalance(
          {
            ...deps,
            account: await account(),
            config,
            caps: await currentSpendCaps(),
            paths: { ledgerPath: paths.ledger, receiptsPath: paths.receipts },
          },
          usd,
        );
      },
      async chat(request) {
        await requireAccountLink();
        return await routerChat(deps, request);
      },
      async openai() {
        await requireAccountLink();
        return await routerCredentials(deps);
      },
    },
    stake: {
      async status() {
        await requireAccountLink();
        return await stakeStatus(deps);
      },
    },
    agent: {
      async run(profileName, task, runOptions = {}) {
        await requireAccountLink();
        const profile = await readAgentProfile(home, profileName, {
          schema: registeredAgentProfileSchema,
        });
        if (profile.wallet !== selected.name) {
          throw new Error(
            `Agent ${profile.name} uses wallet ${profile.wallet}; this client uses ${selected.name}.`,
          );
        }
        const spendCaps = await currentSpendCaps();
        const runDeps = createAgentRunDeps({
          profile,
          config,
          home,
          account: await account(),
          wallet: selected.name,
          spendCaps,
          currentSpendCaps: async () => {
            await account();
            return await currentSpendCaps();
          },
          chat: async (request) => await routerChat(deps, request),
          approve: runOptions.approve ?? (async () => false),
          ...(runOptions.onEvent === undefined ? {} : { onEvent: runOptions.onEvent }),
          ...(options.fetch === undefined ? {} : { fetchImpl: options.fetch }),
          ledgerPath: paths.ledger,
          receiptsPath: paths.receipts,
          ceilingSweep: ceilingSweep(),
        });
        return await runAgent(task, runDeps);
      },
    },
    docs,
  };
}

function docsNamespace(fetchImpl: typeof fetch, env: NodeJS.ProcessEnv) {
  const requestOptions = { env, fetchImpl };
  return {
    async search(query: string, options: { limit?: number } = {}) {
      return await searchDocs(query, { ...requestOptions, ...options });
    },
    async read(pageUrlOrPath: string) {
      return await readDocs(pageUrlOrPath, requestOptions);
    },
    async ask(question: string) {
      return await askDocs(question, requestOptions);
    },
  };
}

function docsOnlyClient(docs: VapiClient["docs"]): VapiClient {
  const unavailable = (): never => {
    throw new KeystoreError(
      "No local account exists. The docs namespace is available; run vapi setup before using wallet-backed SDK methods.",
    );
  };
  const unavailableTask = async () => unavailable();
  const tasks: VapiTasks = {
    search: unavailableTask,
    show: unavailableTask,
    status: unavailableTask,
    pending: unavailableTask,
    checkin: unavailableTask,
    post: unavailableTask,
    propose: unavailableTask,
    submit: unavailableTask,
    commitEntry: unavailableTask,
    claim: unavailableTask,
    poolClaims: unavailableTask,
    award: unavailableTask,
    requestAwardConsent: unavailableTask,
    message: unavailableTask,
    thread: unavailableTask,
    questions: unavailableTask,
    ask: unavailableTask,
    answer: unavailableTask,
    reply: unavailableTask,
    share: unavailableTask,
    execute: unavailableTask,
  };
  return {
    get wallet() {
      return unavailable();
    },
    call: {
      async search() {
        return unavailable();
      },
      async inspect() {
        return unavailable();
      },
      async pay() {
        return unavailable();
      },
    },
    tasks,
    router: {
      async models() {
        return unavailable();
      },
      async usage() {
        return unavailable();
      },
      async buy() {
        return unavailable();
      },
      async chat() {
        return unavailable();
      },
      async openai() {
        return unavailable();
      },
    },
    stake: {
      async status() {
        return unavailable();
      },
    },
    agent: {
      async run() {
        return unavailable();
      },
    },
    docs,
  };
}

function warnWalletOption(): void {
  if (warnedWalletOption) return;
  process.stderr.write(
    "vapi-network: createVapiClient({ wallet }) is deprecated; pass { account } instead.\n",
  );
  warnedWalletOption = true;
}

function injectedAccountWallet(
  wallets: WalletStore,
  config: VapiConfig,
  requestedName: string | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedWallet {
  const name = assertWalletName(
    requestedName?.trim() || env.VAPI_WALLET?.trim() || wallets.defaultName || DEFAULT_WALLET_NAME,
  );
  if (wallets.has(name)) return wallets.resolve({ name, env });
  return {
    name,
    path: wallets.pathFor(name),
    entry: {
      createdAt: "1970-01-01T00:00:00.000Z",
      spendCaps: { ...config.spendCaps },
    },
  };
}
