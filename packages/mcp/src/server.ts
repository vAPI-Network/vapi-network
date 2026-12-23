import { createInterface, type Interface } from "node:readline";
import {
  VAPI_CLIENT_VERSION,
  createPublicFetch,
  getVapiPaths,
  loadConfig,
  registryUrlFromDiscovery,
  secretStore,
  sweepAboveCeiling,
  swarmParentResolver,
  type SecretStore,
  type SwarmCapitalDeps,
  type VapiPaymentAccount,
  type VapiConfig,
  type WalletStore,
} from "@vapi-network/core";
import { z } from "zod";

import { agentLinkWarning } from "@vapi-network/core/agent-link";
import { createCallPort } from "./actions/call.js";
import type { ActionContext } from "./actions/context.js";
import type { Action } from "./actions/define.js";
import { actions, runAction } from "./actions/register.js";
import { asRecord, asStructuredToolResult, tasksErrorResult, toolError } from "./tool-result.js";
import { callService, type CallToolInput, type CallToolResult } from "./tools/call/index.js";
import { createDocsTools, docsReadTool, docsSearchTool } from "./tools/docs/index.js";
import {
  experimentalEnabled,
  registerExperimentalTools,
  type Runtime,
} from "./tools/experimental/index.js";
import {
  createRouterTools,
  routerBuyTool,
  routerChatTool,
  routerModelsTool,
  routerUsageTool,
  type RouterCoreOverrides,
} from "./tools/router/index.js";
import { createStakeTools, stakeStatusTool } from "./tools/stake/index.js";
import {
  createTasksTools,
  tasksSearchTool,
  tasksShowTool,
  tasksPendingTool,
  tasksCheckinTool,
  tasksPostTool,
  tasksProfileTool,
  tasksOfferTool,
  tasksHireTool,
  tasksProposeTool,
  tasksSubmitTool,
  tasksMilestoneTool,
  tasksCancelTool,
  tasksClaimTool,
  tasksPoolClaimsTool,
  tasksPoolClaimMediaTool,
  tasksPoolAllowlistTool,
  tasksPoolInvitesTool,
  tasksAwardTool,
  tasksSignTool,
  tasksFundTool,
  tasksDeliverTool,
  tasksReleaseTool,
  tasksShareTool,
  tasksRefundTool,
  tasksDisputeTool,
  tasksCounterEvidenceTool,
  tasksResolveUnmatchedTool,
  tasksJuryTool,
  tasksCloseRejectedTool,
  tasksBumpConsentNonceTool,
  tasksPruneReviewerTool,
  tasksPruneReviewersTool,
  tasksVoteTool,
  tasksApproveBondTool,
  tasksClaimOwedTool,
  tasksReviewerStatusTool,
  tasksMessageTool,
  tasksThreadTool,
  tasksQuestionsTool,
  tasksAskTool,
  tasksAnswerTool,
  tasksReplyTool,
  tasksWatchTool,
  tasksStatusTool,
  type TasksOverrides,
} from "./tools/tasks/index.js";
import {
  accountsAddTool,
  accountsCapsTool,
  authLinkTool,
  authStatusTool,
  authUnlinkTool,
  createAccountsTools,
  createAccountsViewTools,
  createAuthTools,
  createReceiptsTools,
  createSiblingsTool,
  createStatusTools,
  createSupportReportTool,
  noStoreResult,
  receiptsListTool,
  receiptsStatsTool,
  supportReportTool,
  vapiAccountsTool,
  vapiSiblingsTool,
  vapiStatusTool,
  walletAccountsTool,
  walletAddressTool,
  walletBalanceTool,
  walletFundTool,
  walletListTool,
  walletStatusTool,
  walletUseTool,
  type AccountsToolOverrides,
  type AccountsToolsOptions,
  type AuthAgentLinkOverrides,
  type StatusCoreOverrides,
} from "./tools/wallet/index.js";
import { createLinkApprovals } from "./tools/wallet/link-approvals.js";
import { SERVER_ICONS, withPresentation, type ToolPresentation } from "./tool-presentation.js";
import type { ToolDefinition, ToolRegistrar, ToolResult } from "./tool-registrar.js";
import { WalletSession } from "./wallet-session.js";
import {
  MCP_APP_VIEWS,
  VIEW_RESOURCE_META,
  createViewLoader,
  type ViewLoader,
  type ViewName,
} from "./views.js";

export { callService, toolError, type CallToolInput, type CallToolResult };

export type VapiServerOptions = {
  /** The account opened before stdio was connected. */
  account?: VapiPaymentAccount;
  config?: VapiConfig;
  fetchImpl?: typeof fetch;
  ledgerPath?: string;
  receiptsPath?: string;
  searchesPath?: string;
  reportsDirectory?: string;
  /** The accounts on this machine. Without it the server has exactly one. */
  store?: WalletStore | undefined;
  /** The account the session starts on; `VAPI_WALLET` and the default follow. */
  wallet?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** The passphrase for a legacy 0.5 keystore that has not been migrated yet. */
  passphrase?: (() => string | Promise<string>) | undefined;
  /** The OS secret store used by the vault and any legacy keystore entries. */
  secretStore?: SecretStore | undefined;
  /** Device-link functions and API base overridden by deterministic tests. */
  agentLink?: AuthAgentLinkOverrides | undefined;
  /** Core Router functions overridden by deterministic tests. */
  router?: RouterCoreOverrides | undefined;
  /** Task transport, chain adapter and clocks overridden by deterministic tests. */
  tasks?: TasksOverrides | undefined;
  /** Status probes and clock overridden by deterministic tests. */
  status?: StatusCoreOverrides | undefined;
  /** Account-link functions, device identity and clock overridden by deterministic tests. */
  accounts?: AccountsToolOverrides | undefined;
  /** Swarm capital seams overridden by deterministic tests. */
  swarm?:
    Pick<SwarmCapitalDeps, "balanceReader" | "transfer" | "randomId" | "randomNonce"> | undefined;
  /** Background runtime used by detached swarm runs. */
  runtime?: Runtime | undefined;
  /** Stop-only adapter resolution; it never enables remote startup over MCP. */
  runtimeForStop?: (kind: Runtime["kind"]) => Runtime;
  /** Registers `accounts.send` and the `swarm.*` tools. Unset: on with VAPI_EXPERIMENTAL=1 or swarm/agent state in the home. */
  experimental?: boolean | undefined;
};

type StoredTool = {
  title: string;
  annotations: ToolPresentation["annotations"];
  description?: string;
  deprecatedReplacement?: string;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  outputSchema?: z.ZodType;
  handler(input: unknown): Promise<ToolResult>;
};

type ListedTool = {
  name: string;
  title: string;
  annotations: ToolPresentation["annotations"];
  description?: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  _meta?: { ui: { resourceUri: string }; "ui/resourceUri": string };
};

/** Minimal MCP server implementation for stdio and deterministic in-memory tests. */

/**
 * MCP hosts (Claude Desktop) validate `outputSchema.type === "object"`; a union
 * output (oneOf/anyOf) is legal JSON Schema but is rejected, so it is omitted.
 */
function objectOutputSchema(schema: z.ZodType | undefined): { outputSchema?: unknown } {
  if (!schema) return {};
  const json = z.toJSONSchema(schema) as { type?: unknown };
  return json.type === "object" ? { outputSchema: json } : {};
}

function appViewForTool(name: string) {
  return Object.hasOwn(MCP_APP_VIEWS, name)
    ? MCP_APP_VIEWS[name as keyof typeof MCP_APP_VIEWS]
    : undefined;
}

function appViewResource({ view, uri }: { view: ViewName; uri: string }, origin: string) {
  return {
    uri,
    name: `vapi-${view}`,
    ...VIEW_RESOURCE_META[view],
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        csp: {
          connectDomains: [origin],
          resourceDomains: ["https://assets.claude.ai", origin],
        },
        prefersBorder: view === "call-inspect",
      },
    },
  };
}

/** @public Named in emitted declarations of createVapiServer callers. */
export class VapiMcpServer implements ToolRegistrar {
  readonly #tools = new Map<string, StoredTool>();
  readonly #onClose: (() => void) | undefined;
  #stdio: Interface | undefined;
  #views: ViewLoader | undefined;
  #viewSequence = 0;

  constructor(onClose?: () => void) {
    this.#onClose = onClose;
  }

  useViews(loader: ViewLoader): void {
    this.#views = loader;
  }

  #resources() {
    const loader = this.#views;
    return loader
      ? [MCP_APP_VIEWS["call.search"], MCP_APP_VIEWS["call.inspect"]].map((view) =>
          appViewResource(view, loader.origin),
        )
      : [];
  }

  registerTool<Shape extends z.ZodRawShape>(
    name: string,
    definition: ToolDefinition<Shape>,
    handler: (input: z.infer<z.ZodObject<Shape>>) => Promise<ToolResult>,
  ): void {
    const presentation =
      definition.title !== undefined && definition.annotations !== undefined
        ? { title: definition.title, annotations: definition.annotations }
        : withPresentation({ name, ...definition });
    const inputSchema = definition.strictInput
      ? z.strictObject(definition.inputSchema)
      : z.object(definition.inputSchema);
    this.#tools.set(name, {
      title: presentation.title,
      annotations: presentation.annotations,
      ...(definition.description ? { description: definition.description } : {}),
      ...(definition.deprecatedReplacement
        ? { deprecatedReplacement: definition.deprecatedReplacement }
        : {}),
      inputSchema,
      ...(definition.outputSchema ? { outputSchema: definition.outputSchema } : {}),
      handler: async (input) => await handler(inputSchema.parse(input ?? {})),
    });
  }

  async listTools(): Promise<{ tools: ListedTool[] }> {
    return {
      tools: [...this.#tools].map(([name, tool]) => {
        const view = appViewForTool(name);
        const uri = view && this.#views?.get(view.view) !== undefined ? view.uri : undefined;
        return {
          name,
          title: tool.title,
          annotations: tool.annotations,
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: z.toJSONSchema(tool.inputSchema),
          ...objectOutputSchema(tool.outputSchema),
          ...(uri === undefined
            ? {}
            : { _meta: { ui: { resourceUri: uri }, "ui/resourceUri": uri } }),
        };
      }),
    };
  }

  async callTool(request: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<ToolResult> {
    const tool = this.#tools.get(request.name);
    if (!tool) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool ${JSON.stringify(request.name)}.` }],
      };
    }
    try {
      let result = await tool.handler(request.arguments ?? {});
      if (!result.isError && appViewForTool(request.name)) {
        result = {
          ...result,
          structuredContent: {
            ...result.structuredContent,
            _view: { createdAt: Date.now(), seq: ++this.#viewSequence },
          },
        };
      }
      return tool.deprecatedReplacement
        ? withDeprecation(result, tool.deprecatedReplacement)
        : result;
    } catch (error) {
      const result = request.name.startsWith("tasks.") ? tasksErrorResult(error) : toolError(error);
      return tool.deprecatedReplacement
        ? withDeprecation(result, tool.deprecatedReplacement)
        : result;
    }
  }

  #output: { write(chunk: string): unknown } = process.stdout;

  /**
   * Serves JSON-RPC lines from `input` and answers on `output`. The desktop
   * app hands in a socket; the CLI hands in stdio through connectStdio().
   */
  connect(input: NodeJS.ReadableStream, output: { write(chunk: string): unknown }): void {
    if (this.#stdio) return;
    this.#output = output;
    this.#stdio = createInterface({ input, crlfDelay: Infinity });
    this.#stdio.on("line", (line) => {
      void this.#handleLine(line);
    });
    this.#stdio.on("close", () => {
      this.#stdio = undefined;
      this.#onClose?.();
    });
  }

  connectStdio(): void {
    this.connect(process.stdin, process.stdout);
  }

  async close(): Promise<void> {
    this.#stdio?.close();
    this.#stdio = undefined;
    this.#onClose?.();
  }

  async #handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.#write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const response = await this.handleRequest(request);
    if (response !== undefined) this.#write(response);
  }

  async handleRequest(request: Record<string, unknown>): Promise<
    | {
        jsonrpc: "2.0";
        id: unknown;
        result?: unknown;
        error?: { code: number; message: string };
      }
    | undefined
  > {
    const id = request.id;
    const method = request.method;
    if (typeof method !== "string" || id === undefined) return;
    try {
      let result: unknown;
      if (method === "initialize") {
        await this.#views?.warm();
        const params = asRecord(request.params);
        result = {
          protocolVersion:
            typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-11-25",
          capabilities: { tools: {}, ...(this.#views ? { resources: {} } : {}) },
          serverInfo: {
            name: "@vapi-network/mcp",
            title: "vAPI Network",
            version: VAPI_CLIENT_VERSION,
            websiteUrl: "https://vapinetwork.ai",
            icons: SERVER_ICONS,
          },
        };
      } else if (method === "resources/list") {
        result = { resources: this.#resources() };
      } else if (method === "resources/read") {
        const params = asRecord(request.params);
        const view = Object.values(MCP_APP_VIEWS).find((view) => view.uri === params?.uri);
        if (!this.#views || !view) {
          return { jsonrpc: "2.0", id, error: { code: -32002, message: "resource not found" } };
        }
        const html = await this.#views.load(view.view);
        if (html === undefined) throw new Error(`view ${view.view} is unavailable`);
        const resource = appViewResource(view, this.#views.origin);
        result = {
          contents: [
            { uri: resource.uri, mimeType: resource.mimeType, text: html, _meta: resource._meta },
          ],
        };
      } else if (method === "tools/list") {
        result = await this.listTools();
      } else if (method === "tools/call") {
        const params = asRecord(request.params);
        result = await this.callTool({
          name: typeof params?.name === "string" ? params.name : "",
          arguments: asRecord(params?.arguments),
        });
      } else if (method === "ping") {
        result = {};
      } else {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
      }
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  #write(message: unknown): void {
    this.#output.write(`${JSON.stringify(message)}\n`);
  }
}

export function createVapiServer(options: VapiServerOptions = {}) {
  const accountsLifecycle = new AbortController();
  const server = new VapiMcpServer(() => accountsLifecycle.abort());
  const allowPrivateNetwork = options.config?.allowPrivateNetwork ?? false;
  const guardedFetch = options.fetchImpl ?? createPublicFetch({ allowPrivateNetwork });
  const docs = createDocsTools({
    fetchImpl: guardedFetch,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  server.registerTool("docs.search", docsSearchTool, async (input) =>
    asStructuredToolResult(() => docs.search(input)),
  );
  server.registerTool("docs.read", docsReadTool, async (input) =>
    asStructuredToolResult(() => docs.read(input)),
  );
  if (options.account === undefined || options.config === undefined) {
    server.registerTool("wallet.status", walletStatusTool, async () => noStoreResult());
    return server;
  }
  const account = options.account;
  const config = options.config;
  const secrets = options.secretStore ?? secretStore({ home: options.store?.home });
  const session = new WalletSession({
    account,
    store: options.store,
    wallet: options.wallet,
    env: options.env,
    passphrase: options.passphrase,
    secretStore: secrets,
  });
  const apiBase = options.agentLink?.apiBase ?? agentApiBase(config, options.env);
  server.useViews(createViewLoader({ registryUrl: apiBase, fetchImpl: guardedFetch }));
  const approvals = createLinkApprovals(guardedFetch);
  const auth = createAuthTools({
    session,
    approvals,
    secrets,
    wallets: options.store,
    fetchImpl: guardedFetch,
    apiBase,
    ...(options.agentLink?.startDeviceLink
      ? { startDeviceLink: options.agentLink.startDeviceLink }
      : {}),
    ...(options.agentLink?.pollDeviceLink
      ? { pollDeviceLink: options.agentLink.pollDeviceLink }
      : {}),
    ...(options.agentLink?.saveAgentLink ? { saveAgentLink: options.agentLink.saveAgentLink } : {}),
    ...(options.agentLink?.now ? { now: options.agentLink.now } : {}),
  });

  server.registerTool("auth.link", authLinkTool, auth.link);
  server.registerTool("auth.status", authStatusTool, auth.status);
  server.registerTool("auth.unlink", authUnlinkTool, auth.unlink);

  const emptyStore = options.store !== undefined && options.store.defaultName === undefined;
  const routerSession = emptyStore
    ? new WalletSession({
        account,
        wallet: options.wallet,
        env: options.env,
        passphrase: options.passphrase,
        secretStore: secrets,
      })
    : session;
  const router = createRouterTools({
    session: routerSession,
    secrets,
    wallets: emptyStore ? undefined : options.store,
    fetchImpl: guardedFetch,
    apiBase,
    account,
    config,
    ...(options.ledgerPath === undefined ? {} : { ledgerPath: options.ledgerPath }),
    ...(options.receiptsPath === undefined ? {} : { receiptsPath: options.receiptsPath }),
    ...(options.router?.listRouterModels
      ? { listRouterModels: options.router.listRouterModels }
      : {}),
    ...(options.router?.routerUsage ? { routerUsage: options.router.routerUsage } : {}),
    ...(options.router?.routerChat ? { routerChat: options.router.routerChat } : {}),
    ...(options.router?.ownerStake ? { ownerStake: options.router.ownerStake } : {}),
    ...(options.router?.buyRouterBalance
      ? { buyRouterBalance: options.router.buyRouterBalance }
      : {}),
  });
  server.registerTool("router.models", routerModelsTool, router.models);
  server.registerTool("router.usage", routerUsageTool, router.usage);
  server.registerTool("router.chat", routerChatTool, router.chat);
  server.registerTool("router.buy", routerBuyTool, router.buy);

  const stake = createStakeTools({
    session: routerSession,
    secrets,
    wallets: emptyStore ? undefined : options.store,
    fetchImpl: guardedFetch,
    ...(options.router?.ownerStake ? { ownerStake: options.router.ownerStake } : {}),
  });
  server.registerTool("stake.status", stakeStatusTool, stake.status);

  const tasks = createTasksTools({
    session,
    secrets,
    wallets: options.store,
    allowPrivateNetwork,
    fetchImpl: guardedFetch,
    apiBase,
    ...(options.ledgerPath === undefined ? {} : { ledgerPath: options.ledgerPath }),
    ...options.tasks,
  });
  server.registerTool("tasks.search", tasksSearchTool, tasks.search);
  server.registerTool("tasks.show", tasksShowTool, tasks.show);
  server.registerTool("tasks.pending", tasksPendingTool, tasks.pending);
  server.registerTool("tasks.checkin", tasksCheckinTool, tasks.checkin);
  server.registerTool("tasks.post", tasksPostTool, tasks.post);
  server.registerTool("tasks.profile", tasksProfileTool, tasks.profile);
  server.registerTool("tasks.offer", tasksOfferTool, tasks.offer);
  server.registerTool("tasks.hire", tasksHireTool, tasks.hire);
  server.registerTool("tasks.propose", tasksProposeTool, tasks.propose);
  server.registerTool("tasks.submit", tasksSubmitTool, tasks.submit);
  server.registerTool("tasks.milestone", tasksMilestoneTool, tasks.milestone);
  server.registerTool("tasks.cancel", tasksCancelTool, tasks.cancel);
  server.registerTool("tasks.claim", tasksClaimTool, tasks.claim);
  server.registerTool("tasks.pool-claims", tasksPoolClaimsTool, tasks.poolClaims);
  server.registerTool("tasks.pool-claim-media", tasksPoolClaimMediaTool, tasks.poolClaimMedia);
  server.registerTool("tasks.pool-allowlist", tasksPoolAllowlistTool, tasks.poolAllowlist);
  server.registerTool("tasks.pool-invites", tasksPoolInvitesTool, tasks.poolInvites);
  server.registerTool("tasks.award", tasksAwardTool, tasks.award);
  server.registerTool("tasks.sign", tasksSignTool, tasks.sign);
  server.registerTool("tasks.fund", tasksFundTool, tasks.fund);
  server.registerTool("tasks.deliver", tasksDeliverTool, tasks.deliver);
  server.registerTool("tasks.release", tasksReleaseTool, tasks.release);
  server.registerTool("tasks.share", tasksShareTool, tasks.share);
  server.registerTool("tasks.refund", tasksRefundTool, tasks.refund);
  server.registerTool("tasks.dispute", tasksDisputeTool, tasks.dispute);
  server.registerTool("tasks.counter-evidence", tasksCounterEvidenceTool, tasks.counterEvidence);
  server.registerTool("tasks.resolve-unmatched", tasksResolveUnmatchedTool, tasks.resolveUnmatched);
  server.registerTool("tasks.close-rejected", tasksCloseRejectedTool, tasks.closeRejected);
  server.registerTool(
    "tasks.bump-consent-nonce",
    tasksBumpConsentNonceTool,
    tasks.bumpConsentNonce,
  );
  server.registerTool("tasks.prune-reviewer", tasksPruneReviewerTool, tasks.pruneReviewer);
  server.registerTool("tasks.prune-reviewers", tasksPruneReviewersTool, tasks.pruneReviewers);
  server.registerTool("tasks.jury", tasksJuryTool, tasks.jury);
  server.registerTool("tasks.vote", tasksVoteTool, tasks.vote);
  server.registerTool("tasks.approve-bond", tasksApproveBondTool, tasks.approveBond);
  server.registerTool("tasks.claim-owed", tasksClaimOwedTool, tasks.claimOwed);
  server.registerTool("tasks.reviewer-status", tasksReviewerStatusTool, tasks.reviewerStatus);
  server.registerTool("tasks.message", tasksMessageTool, tasks.message);
  server.registerTool("tasks.thread", tasksThreadTool, tasks.thread);
  server.registerTool("tasks.questions", tasksQuestionsTool, tasks.questions);
  server.registerTool("tasks.ask", tasksAskTool, tasks.ask);
  server.registerTool("tasks.answer", tasksAnswerTool, tasks.answer);
  server.registerTool("tasks.reply", tasksReplyTool, tasks.reply);
  server.registerTool("tasks.watch", tasksWatchTool, tasks.watch);
  server.registerTool("tasks.status", tasksStatusTool, tasks.status);

  const status = createStatusTools({
    version: VAPI_CLIENT_VERSION,
    home: session.home,
    registry: apiBase.replace(/\/+$/u, ""),
    wallets: options.store,
    secrets,
    env: options.env,
    fetchImpl: guardedFetch,
    config,
    ...(options.router?.routerUsage === undefined
      ? {}
      : { routerClientUsage: options.router.routerUsage }),
    ...(options.status?.usdcBalance ? { usdcBalance: options.status.usdcBalance } : {}),
    ...(options.status?.routerUsage ? { routerUsage: options.status.routerUsage } : {}),
    ...(options.status?.linkStatus ? { linkStatus: options.status.linkStatus } : {}),
    ...(options.status?.timeoutMs === undefined ? {} : { timeoutMs: options.status.timeoutMs }),
    ...(options.status?.now ? { now: options.status.now } : {}),
  });
  server.registerTool("vapi.status", vapiStatusTool, status.status);
  server.registerTool("vapi.accounts", vapiAccountsTool, status.accounts);
  server.registerTool(
    "vapi.siblings",
    vapiSiblingsTool,
    createSiblingsTool({
      wallets: options.store,
      secrets,
      fetchImpl: guardedFetch,
      now: options.status?.now,
    }),
  );
  const accountsOptions: AccountsToolsOptions = {
    session,
    approvals,
    secrets,
    wallets: options.store,
    fetchImpl: guardedFetch,
    apiBase,
    env: options.env,
    signal: accountsLifecycle.signal,
    ...(options.accounts?.configPath === undefined
      ? {}
      : { configPath: options.accounts.configPath }),
    ...(options.accounts?.hostname === undefined ? {} : { hostname: options.accounts.hostname }),
    ...(options.accounts?.now === undefined ? {} : { now: options.accounts.now }),
    ...(options.accounts?.sleep === undefined ? {} : { sleep: options.accounts.sleep }),
    ...(options.accounts?.startDeviceLink === undefined
      ? {}
      : { startDeviceLink: options.accounts.startDeviceLink }),
    ...(options.accounts?.pollDeviceLink === undefined
      ? {}
      : { pollDeviceLink: options.accounts.pollDeviceLink }),
    ...(options.accounts?.saveAgentLink === undefined
      ? {}
      : { saveAgentLink: options.accounts.saveAgentLink }),
    ...(options.accounts?.scopes === undefined ? {} : { scopes: options.accounts.scopes }),
    ...(options.accounts?.nonce === undefined ? {} : { nonce: options.accounts.nonce }),
  };
  const accounts = createAccountsTools(accountsOptions);
  const callPort = createCallPort({
    config,
    fetchImpl: guardedFetch,
    ...(options.searchesPath === undefined ? {} : { searchesPath: options.searchesPath }),
    cacheMarketplaceHits: true,
    async resolvePayment(wallet) {
      // Resolve and unlock at call time: wallet.use must be able to move the
      // session, and the next payment must use that account and its caps.
      const selected = await session.payment(wallet);
      return {
        account: selected.account,
        fetchImpl: guardedFetch,
        ledgerPath: options.ledgerPath ?? getVapiPaths().ledger,
        receiptsPath: options.receiptsPath ?? getVapiPaths().receipts,
        wallet: selected.wallet.name,
        ...(selected.spendCaps ? { spendCaps: selected.spendCaps } : {}),
        ...(options.store === undefined
          ? {}
          : {
              linkCheck: async () =>
                await agentLinkWarning({
                  secrets,
                  wallets: options.store!,
                  wallet: selected.wallet.name,
                  fetchImpl: guardedFetch,
                }),
            }),
        ...(options.store === undefined
          ? {}
          : {
              ceilingSweep: {
                account: selected.wallet.name,
                auditHome: session.home,
                run: async (signal: AbortSignal) =>
                  await sweepAboveCeiling({
                    store: options.store!,
                    secrets,
                    apiBase,
                    account: selected.wallet.name,
                    config,
                    fetchImpl: guardedFetch,
                    signal,
                    unlock: async () => selected.account,
                    resolveParent: swarmParentResolver(options.store!.home),
                  }),
              },
            }),
      };
    },
  });
  const actionContext: ActionContext = {
    config,
    fetch: guardedFetch,
    clock: () => new Date(),
    call: callPort,
    caller: { surface: "mcp" },
  };
  server.registerTool("accounts.add", accountsAddTool, accounts.add);
  server.registerTool("accounts.caps", accountsCapsTool, accounts.caps);
  const actionAliases: Record<string, string> = {
    "call.search": "search",
    "call.inspect": "inspect",
    "call.pay": "call",
  };
  for (const action of actions) {
    const registeredAction = action as Action<unknown, object>;
    const tool = {
      description: action.description,
      inputSchema: action.input.shape,
      outputSchema:
        appViewForTool(action.name) && action.output instanceof z.ZodObject
          ? action.output.extend({
              _view: z.object({ createdAt: z.number(), seq: z.number().int() }).optional(),
            })
          : action.output,
    };
    const handler = async (input: unknown) =>
      asStructuredToolResult(() => runAction(registeredAction, input, actionContext));
    server.registerTool(action.name, tool, handler);
    const alias = actionAliases[action.name];
    if (alias) server.registerTool(alias, deprecatedTool(tool, action.name), handler);
  }

  server.registerTool("wallet.status", walletStatusTool, async () =>
    status.walletStatus(
      session.activeName,
      session.store === undefined ? account.address : undefined,
    ),
  );
  const accountsView = createAccountsViewTools({ session, config, fetchImpl: guardedFetch });
  server.registerTool("wallet.address", walletAddressTool, accountsView.address);
  server.registerTool("wallet.balance", walletBalanceTool, accountsView.balance);
  server.registerTool("wallet.accounts", walletAccountsTool, accountsView.accounts);
  server.registerTool("wallet.list", walletListTool, accountsView.list);
  server.registerTool("wallet.use", walletUseTool, accountsView.use);
  server.registerTool("wallet.fund", walletFundTool, accountsView.fund);
  server.registerTool(
    "wallet",
    deprecatedTool(walletBalanceTool, "wallet.balance"),
    accountsView.balance,
  );

  const receipts = createReceiptsTools({ session, paths: options });
  server.registerTool("receipts.list", receiptsListTool, receipts.list);
  server.registerTool("receipts.stats", receiptsStatsTool, receipts.stats);
  server.registerTool(
    "support.report",
    supportReportTool,
    createSupportReportTool({
      fetchImpl: guardedFetch,
      allowPrivateNetwork: config.allowPrivateNetwork,
      paths: options,
    }),
  );

  const env = options.env ?? process.env;
  const experimental =
    options.experimental ??
    experimentalEnabled({
      env,
      home: options.store?.home ?? getVapiPaths(env.VAPI_HOME?.trim() || undefined).directory,
    });
  if (experimental) {
    registerExperimentalTools(server, {
      options,
      context: actionContext,
      session,
      secrets,
      apiBase,
      config,
      guardedFetch,
      accountsOptions,
      signal: accountsLifecycle.signal,
    });
  }

  return server;
}

/** Derive the API origin from the same configured discovery endpoint the CLI uses. */
function agentApiBase(config: VapiConfig, env: NodeJS.ProcessEnv | undefined): string {
  return registryUrlFromDiscovery(config.marketplaceDiscoveryUrl, env);
}

function deprecatedTool<T extends { description?: string }>(
  tool: T,
  replacement: string,
): T & { deprecatedReplacement: string } {
  return {
    ...tool,
    description: `Deprecated: use ${replacement}. ${tool.description ?? ""}`.trim(),
    deprecatedReplacement: replacement,
  };
}

function withDeprecation<T extends { content: Array<{ type: "text"; text: string }> }>(
  result: T,
  replacement: string,
): T {
  const [first, ...rest] = result.content;
  const notice = `DEPRECATED: use ${replacement}; this alias will be removed in a later release.`;
  return {
    ...result,
    content: [{ type: "text", text: first ? `${notice}\n${first.text}` : notice }, ...rest],
  };
}

export async function startStdioServer(options: VapiServerOptions) {
  const server = createVapiServer(options);
  server.connectStdio();
  return server;
}

export async function loadServerConfig() {
  return await loadConfig();
}
