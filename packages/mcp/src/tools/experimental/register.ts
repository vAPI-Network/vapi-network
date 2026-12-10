import {
  ARC_MAINNET_CAIP2,
  BASE_MAINNET_CAIP2,
  MovementError,
  RUN_ID_PATTERN,
  SWARM_NAME_PATTERN,
  SwarmError,
  TransferError,
  addSwarmMember,
  dissolveSwarm,
  fundSwarm,
  getVapiPaths,
  leaveSwarm,
  readSwarm,
  rebalanceSwarm,
  setupSwarm,
  spendCapsForWallet,
  sweepAboveCeiling,
  swarmParentResolver,
  swarmStatus,
  type SecretStore,
  type SwarmCapitalDeps,
  type SwarmFundResult,
  type SwarmSetupResult,
  type VapiConfig,
  type WalletStore,
} from "@vapi-network/core";
import { routerChat as coreRouterChat } from "@vapi-network/core/router-client";
import { z } from "zod";

import type { ActionContext } from "../../actions/context.js";
import type { Action } from "../../actions/define.js";
import { runAction } from "../../actions/register.js";
import type { ToolRegistrar } from "../../tool-registrar.js";
import { asStructuredToolResult, toolError } from "../../tool-result.js";
import type { WalletSession } from "../../wallet-session.js";
import type { RouterCoreOverrides } from "../router/router.js";
import type { AccountsToolsOptions } from "../wallet/accounts.js";
import { accountsSend, accountsSendTool, createAccountsPort } from "./accounts.js";
import { createAgentRunDeps } from "./agent/deps.js";
import {
  listRunRecords,
  redactRunText,
  refreshRunRecord,
  RuntimeError,
  type Runtime,
  startDetachedSwarmRun,
  stopRun,
  summarizeRunRecord,
} from "./agent/runtime.js";
import { runSwarm, SwarmRunError } from "./agent/swarm-run.js";
import type { SwarmPort } from "./context.js";
import { detachedRunSummarySchema } from "./agent/run-types.js";
import { swarmAgentActions } from "./swarm-agent.js";
import { swarmActions, type SwarmSetupOutput } from "./swarm.js";

type ExperimentalServerOptions = {
  store?: WalletStore | undefined;
  ledgerPath?: string;
  receiptsPath?: string;
  env?: NodeJS.ProcessEnv | undefined;
  router?: RouterCoreOverrides | undefined;
  swarm?:
    Pick<SwarmCapitalDeps, "balanceReader" | "transfer" | "randomId" | "randomNonce"> | undefined;
  runtime?: Runtime | undefined;
  runtimeForStop?: (kind: Runtime["kind"]) => Runtime;
};

export type ExperimentalToolsDeps = {
  options: ExperimentalServerOptions;
  context: ActionContext;
  session: WalletSession;
  secrets: SecretStore;
  apiBase: string;
  config: VapiConfig;
  guardedFetch: typeof fetch;
  accountsOptions: AccountsToolsOptions;
  signal: AbortSignal;
};

export function registerExperimentalTools(
  server: ToolRegistrar,
  deps: ExperimentalToolsDeps,
): void {
  const {
    options,
    context,
    session,
    secrets,
    apiBase,
    config,
    guardedFetch,
    accountsOptions,
    signal,
  } = deps;
  const accountsPort = createAccountsPort(accountsOptions);
  const swarmLinkOptions = {
    home: session.home,
    store: options.store!,
    secrets,
    apiBase,
    surface: "mcp" as const,
    fetchImpl: guardedFetch,
    signal,
    ...(accountsOptions.configPath === undefined ? {} : { configPath: accountsOptions.configPath }),
    ...(accountsOptions.env === undefined ? {} : { env: accountsOptions.env }),
    ...(accountsOptions.hostname === undefined ? {} : { hostname: accountsOptions.hostname }),
    ...(accountsOptions.now === undefined ? {} : { now: () => new Date(accountsOptions.now!()) }),
    ...(accountsOptions.sleep === undefined ? {} : { sleep: accountsOptions.sleep }),
    ...(accountsOptions.startDeviceLink === undefined
      ? {}
      : { startDeviceLink: accountsOptions.startDeviceLink }),
    ...(accountsOptions.pollDeviceLink === undefined
      ? {}
      : { pollDeviceLink: accountsOptions.pollDeviceLink }),
    ...(accountsOptions.saveAgentLink === undefined
      ? {}
      : { saveAgentLink: accountsOptions.saveAgentLink }),
  };
  const swarmCapitalDependencies = (): SwarmCapitalDeps => ({
    home: session.home,
    store: options.store!,
    secrets,
    apiBase,
    config,
    fetchImpl: guardedFetch,
    ...(options.ledgerPath === undefined ? {} : { ledgerPath: options.ledgerPath }),
    ...(accountsOptions.now === undefined ? {} : { now: accountsOptions.now }),
    ...options.swarm,
    reconcileRuns: async ({ home, name }) => {
      const records = await listRunRecords(home, { swarm: name });
      for (const record of records) {
        if (record.kind === "local") await refreshRunRecord(home, record, options.runtime);
      }
    },
    unlock: async (account) => {
      const selected = await session.payment(account);
      return {
        address: selected.account.address,
        signTypedData: async (typedData) => await selected.account.signTypedData(typedData),
      };
    },
  });
  const swarmPort: SwarmPort | undefined =
    options.store === undefined
      ? undefined
      : {
          async setup(input) {
            const { fundUsd, from, network, ...setup } = input;
            const result = await setupSwarm({
              ...swarmLinkOptions,
              ...setup,
              ...(network === undefined
                ? {}
                : { network: network === "base" ? BASE_MAINNET_CAIP2 : ARC_MAINNET_CAIP2 }),
            });
            const fund =
              fundUsd === undefined
                ? undefined
                : await fundSwarm(
                    { name: input.name, amountUsd: fundUsd, from: from!, setup: true },
                    swarmCapitalDependencies(),
                  );
            if (fund !== undefined) result.swarm = await readSwarm(session.home, input.name);
            return publicSwarmSetupResult(result, "setup", fund);
          },
          async add(input) {
            const result = await addSwarmMember({ ...swarmLinkOptions, ...input });
            return publicSwarmSetupResult(result, "add");
          },
          async leave(input) {
            return await leaveSwarm(input, swarmCapitalDependencies());
          },
          async fund(input) {
            return await fundSwarm(input, swarmCapitalDependencies());
          },
          async rebalance(input) {
            return await rebalanceSwarm(input, swarmCapitalDependencies());
          },
          async status(input) {
            const status = await swarmStatus({
              ...input,
              home: session.home,
              store: options.store!,
              config,
              fetchImpl: guardedFetch,
            });
            const ended = (await listRunRecords(session.home, { swarm: input.name }))
              .filter((record) => record.state === "ended")
              .map(summarizeRunRecord);
            return { ...status, ...(ended.length === 0 ? {} : { runs: ended }) };
          },
          async dissolve(input) {
            return await dissolveSwarm(input, swarmCapitalDependencies());
          },
        };

  const actionContext: ActionContext = {
    ...context,
    accounts: accountsPort,
    swarm: swarmPort,
    ...(options.store === undefined
      ? {}
      : {
          swarmRun: {
            async run(input) {
              if (input.detach === true) {
                if (options.runtime === undefined) {
                  throw new Error("detached runs are not available in this MCP server");
                }
                return await startDetachedSwarmRun(
                  { ...input, mode: input.mode ?? "lead" },
                  {
                    home: session.home,
                    store: options.store!,
                    runtime: options.runtime,
                    ...(options.ledgerPath === undefined ? {} : { ledgerPath: options.ledgerPath }),
                  },
                );
              }
              return await runSwarm(
                { ...input, mode: input.mode ?? "lead" },
                {
                  home: session.home,
                  store: options.store!,
                  capital: swarmCapitalDependencies(),
                  async status(name) {
                    return await swarmStatus({
                      name,
                      home: session.home,
                      store: options.store!,
                      config,
                      fetchImpl: guardedFetch,
                    });
                  },
                  async depsForMember(member, runOpts) {
                    const selected = await session.payment(member.account);
                    const spendCaps =
                      selected.spendCaps ??
                      (await spendCapsForWallet(options.store!, selected.wallet.name));
                    const paths = getVapiPaths(session.home);
                    const chatRequest = options.router?.routerChat ?? coreRouterChat;
                    const chat = async (request: Parameters<typeof coreRouterChat>[1]) =>
                      await chatRequest(
                        {
                          secrets,
                          wallets: options.store!,
                          wallet: selected.wallet.name,
                          fetchImpl: guardedFetch,
                          refill: {
                            account: selected.account,
                            config,
                            caps: async () => {
                              await options.store!.reload();
                              return await spendCapsForWallet(options.store!, selected.wallet.name);
                            },
                            paths: {
                              ledgerPath: options.ledgerPath ?? paths.ledger,
                              receiptsPath: options.receiptsPath ?? paths.receipts,
                            },
                            run: { id: runOpts.runId, ...runOpts.runMeta },
                            runBudget: runOpts.budget,
                          },
                        },
                        request,
                      );
                    return createAgentRunDeps({
                      profile: runOpts.profile,
                      config,
                      home: session.home,
                      account: selected.account,
                      wallet: selected.wallet.name,
                      spendCaps,
                      currentSpendCaps: async () => {
                        await options.store!.reload();
                        return await spendCapsForWallet(options.store!, selected.wallet.name);
                      },
                      chat,
                      approve: async () => false,
                      tty: false,
                      fetchImpl: guardedFetch,
                      ...(options.ledgerPath === undefined
                        ? {}
                        : { ledgerPath: options.ledgerPath }),
                      ...(options.receiptsPath === undefined
                        ? {}
                        : { receiptsPath: options.receiptsPath }),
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
                      budget: runOpts.budget,
                      runId: runOpts.runId,
                      runMeta: runOpts.runMeta,
                    });
                  },
                  ...(options.ledgerPath === undefined ? {} : { ledgerPath: options.ledgerPath }),
                },
              );
            },
          },
          swarmRuns: {
            async list(input) {
              await readSwarm(session.home, input.name);
              const records = await listRunRecords(session.home, { swarm: input.name });
              const refreshed = await Promise.all(
                records.map(async (record) =>
                  record.kind === "local"
                    ? await refreshRunRecord(session.home, record, options.runtime)
                    : record,
                ),
              );
              return { swarm: input.name, runs: refreshed.map(summarizeRunRecord) };
            },
          },
        }),
  };
  server.registerTool("accounts.send", accountsSendTool, async (input) =>
    asStructuredToolResult(
      () => runAction(accountsSend, input, actionContext),
      accountsSendErrorResult,
    ),
  );

  const stopInput = z
    .strictObject({
      name: z.string().regex(SWARM_NAME_PATTERN),
      runId: z.string().regex(RUN_ID_PATTERN).optional(),
      all: z.boolean().optional(),
    })
    .refine((input) => (input.runId !== undefined) !== (input.all === true), {
      message: "Provide exactly one of runId or all: true.",
    });
  server.registerTool(
    "swarm.stop",
    {
      description:
        "Stop one or all tracked local workers of a swarm, including unknown runs. Failed stops remain unresolved. Does not move money or expose CLI-only human confirmation.",
      inputSchema: stopInput.shape,
      strictInput: true,
      outputSchema: z.object({
        swarm: z.string(),
        stopped: z.array(detachedRunSummarySchema),
        unchanged: z.array(detachedRunSummarySchema),
        failed: z.array(
          z.object({ runId: z.string(), member: z.string(), code: z.string(), error: z.string() }),
        ),
      }),
    },
    async (rawInput) => {
      const result = await asStructuredToolResult(
        async () => {
          const input = stopInput.parse(rawInput);
          await readSwarm(session.home, input.name);
          const records = await listRunRecords(session.home, { swarm: input.name });
          const targets =
            input.all === true ? records : records.filter((record) => record.runId === input.runId);
          if (input.runId !== undefined && targets.length === 0)
            throw new RuntimeError(
              "run_not_found",
              `Run ${input.runId} was not found for swarm ${input.name}.`,
            );
          const stopped: ReturnType<typeof summarizeRunRecord>[] = [];
          const unchanged: ReturnType<typeof summarizeRunRecord>[] = [];
          const failed: Array<{ runId: string; member: string; code: string; error: string }> = [];
          for (const record of targets) {
            if (record.kind !== "local") {
              failed.push({
                runId: record.runId,
                member: record.member.account,
                code: "runtime_unavailable",
                error: record.detail,
              });
              continue;
            }
            if (
              record.state !== "starting" &&
              record.state !== "running" &&
              record.state !== "unknown"
            ) {
              unchanged.push(summarizeRunRecord(record));
              continue;
            }
            try {
              const runtime = options.runtimeForStop?.(record.kind) ?? options.runtime;
              if (runtime?.kind !== record.kind)
                throw new RuntimeError(
                  "runtime_unavailable",
                  `Runtime ${record.kind} is unavailable. Stop it with: vapi swarm stop ${input.name} --all`,
                );
              const updated = await stopRun({ home: session.home, runtime, record });
              (updated.state === "stopped" ? stopped : unchanged).push(summarizeRunRecord(updated));
            } catch (error) {
              failed.push({
                runId: record.runId,
                member: record.member.account,
                code: error instanceof RuntimeError ? error.code : "runtime_stop_failed",
                error: redactRunText(
                  error instanceof Error ? error.message : String(error),
                  options.env ?? process.env,
                ),
              });
            }
          }
          return { swarm: input.name, stopped, unchanged, failed };
        },
        (error) =>
          error instanceof RuntimeError
            ? {
                isError: true as const,
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify({ code: error.code, message: error.message }),
                  },
                ],
              }
            : swarmErrorResult(error),
      );
      return !("isError" in result) &&
        Array.isArray(result.structuredContent.failed) &&
        result.structuredContent.failed.length > 0
        ? { ...result, isError: true as const }
        : result;
    },
  );

  for (const action of swarmActions) {
    const registeredAction = action as Action<unknown, object>;
    server.registerTool(
      action.name,
      {
        description: action.description,
        inputSchema: action.input.shape,
        outputSchema: action.output,
      },
      async (input) =>
        asStructuredToolResult(
          () => runAction(registeredAction, input, actionContext),
          swarmErrorResult,
        ),
    );
  }

  for (const action of swarmAgentActions) {
    const registeredAction = action as Action<unknown, object>;
    server.registerTool(
      action.name,
      {
        description: action.description,
        inputSchema: action.input.shape,
        outputSchema: action.output,
      },
      async (input) =>
        asStructuredToolResult(
          () => runAction(registeredAction, input, actionContext),
          swarmErrorResult,
        ),
    );
  }
}

function publicSwarmSetupResult(
  result: SwarmSetupResult,
  operation: "setup" | "add",
  fund?: SwarmFundResult,
): SwarmSetupOutput {
  const next = result.next.map((step) =>
    step.kind === "caps"
      ? step
      : {
          kind: step.kind,
          account: step.account,
          userCode: step.userCode,
          verificationUri: step.verificationUri,
          expiresInSeconds: step.expiresInSeconds,
        },
  );
  const message =
    next.length === 0
      ? operation === "setup"
        ? `Swarm ${result.swarm.name} is set up.`
        : `The swarm member is ready in ${result.swarm.name}.`
      : `Complete ${next.length} next ${next.length === 1 ? "step" : "steps"}, then rerun swarm.${operation}.`;
  return {
    swarm: result.swarm,
    members: result.members,
    next,
    ...(fund === undefined ? {} : { fund }),
    message,
  };
}

function accountsSendErrorResult(error: unknown) {
  if (!(error instanceof TransferError)) return toolError(error);
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ code: error.code, message: error.message }),
      },
    ],
  };
}

function swarmErrorResult(error: unknown) {
  if (
    !(error instanceof SwarmError) &&
    !(error instanceof SwarmRunError) &&
    !(error instanceof MovementError) &&
    !(error instanceof TransferError)
  ) {
    return toolError(error);
  }
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ code: error.code, message: error.message }),
      },
    ],
  };
}
