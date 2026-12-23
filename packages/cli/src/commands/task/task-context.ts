import { randomUUID } from "node:crypto";

import { getVapiPaths, KeystoreError, loadConfig } from "@vapi-network/core";
import {
  createPendingTransactions,
  createScopeBindings,
  createTasksChain,
  createTasksRpcFor,
  lazyTasksChain,
  missingTasksChain,
  normalizeTaskV2Outcomes,
  parseTaskDuration as parseCoreTaskDuration,
  publicNotFoundFetch,
  readTaskV2Limits,
  resolveTaskBearer,
  taskRequest as coreTaskRequest,
  taskV2OutcomeLines,
  terminalText,
  waitForPoolClaims,
  TaskInputError,
  TaskOperationError,
  type PendingTransactions,
  type SignedScopeTerms,
  type TaskV2LimitsReader,
  type TasksChain,
  type TasksClient,
  type TasksClientOptions,
} from "@vapi-network/core/tasks";
import { createHostedTasksClient } from "@vapi-network/mcp";

import { parseArguments, UsageError } from "../../args.js";
import {
  commandFetch,
  getEnvironment,
  type CliDependencies,
  type CliIo,
} from "../../cli-context.js";
import { registryBaseUrl } from "../../registry.js";
import { NOT_LINKED_MESSAGE } from "../../require-link.js";
import {
  getSecretStore,
  targetWallet,
  unlockTarget,
  type WalletTarget,
} from "../../wallet-session.js";

type Parsed = ReturnType<typeof parseArguments>;
type TaskRoute = keyof TasksClient;

export class TaskCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly manifestHash?: `0x${string}`,
    readonly prefixCode = false,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TaskCommandError";
  }
}

export function mapTaskError(error: unknown): unknown {
  if (error instanceof TaskInputError) return new UsageError(error.message);
  if (error instanceof TaskOperationError) {
    const retryAfter = error.details?.retryAfter;
    const hint =
      typeof retryAfter !== "string" || !retryAfter
        ? ""
        : /^\d+$/u.test(retryAfter)
          ? ` Retry after ${retryAfter} seconds.`
          : ` Retry-After: ${terminalText(retryAfter)}.`;
    return new TaskCommandError(
      error.code,
      error.message + hint,
      error.manifestHash,
      true,
      error.details,
    );
  }
  return error;
}

export async function mapped<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw mapTaskError(error);
  }
}

/** Relative milliseconds; timestamps are measured from the supplied clock. */
export function parseTaskDuration(text: string, now: Date): number {
  try {
    return parseCoreTaskDuration(text, now);
  } catch (error) {
    throw mapTaskError(error);
  }
}

export function taskIndexTimeout(parsed: Parsed, now: Date) {
  const timeoutLabel = parsed.one("--timeout") ?? "120s";
  const timeoutMs = parseTaskDuration(timeoutLabel, now);
  if (timeoutMs <= 0) throw new UsageError("--timeout must be positive.");
  return { timeoutLabel, timeoutMs };
}

export async function waitAfterPoolAction(
  context: TaskContext,
  io: CliIo,
  dependencies: CliDependencies,
  input: ReturnType<typeof taskIndexTimeout> & {
    orderId: string;
    payout?: { claimant: string; transactionHash: string | null };
  },
) {
  const target = input.payout ? "payout-indexed" : "pool-indexed";
  const { wait } = await waitForPoolClaims(context, {
    ...input,
    ...(dependencies.now ? { now: dependencies.now } : {}),
    sleep: context.sleep,
  });
  if (!wait.reached) {
    const check = `Check later with vapi task pool-claims ${input.orderId} --wait.`;
    const reason = wait.error
      ? `vAPI could not be read (${terminalText(wait.error.code)})`
      : input.payout
        ? `vAPI has not listed it under pool-claims yet after ${input.timeoutLabel}`
        : `vAPI has not indexed the pool yet after ${input.timeoutLabel}`;
    io.stderr(
      input.payout
        ? `The payout is confirmed (${input.payout.transactionHash ?? "transaction hash unavailable"}). ${reason}; do not pay this wallet again. ${check}`
        : `Funding is confirmed. ${reason}; do not fund or post again. ${check}`,
    );
  }
  return { ...wait, target };
}

export type TaskContext = {
  client: TasksClient;
  fetchImpl: typeof fetch;
  limitsV2?: TaskV2LimitsReader;
  chain: TasksChain;
  pending?: PendingTransactions;
  baseUrl: string;
  target?: WalletTarget;
  token?: string;
  randomUUID: () => string;
  sleep: (milliseconds: number) => Promise<void>;
  signInHint: string;
};

/** Reuses wallet selection, registry configuration and device-link credentials. */
export async function taskContext(
  parsed: Parsed,
  io: CliIo,
  dependencies: CliDependencies,
  publicOnly = false,
): Promise<TaskContext> {
  const env = getEnvironment(dependencies);
  const config = await loadConfig(getVapiPaths().config, env, { notice: io.stderr });
  const baseUrl = registryBaseUrl(config);
  const fetchImpl = commandFetch(dependencies, config);
  let target: WalletTarget | undefined;
  try {
    target = await targetWallet(parsed, dependencies);
  } catch (error) {
    if (!(
      error instanceof KeystoreError &&
      error.message === "No wallet yet. Run vapi setup." &&
      parsed.one("--wallet") === undefined &&
      !env.VAPI_WALLET?.trim()
    ))
      throw error;
  }
  const token =
    publicOnly || target === undefined
      ? undefined
      : await mapped(() =>
          resolveTaskBearer({
            secrets: getSecretStore(dependencies),
            wallets: target.store as unknown as Parameters<typeof resolveTaskBearer>[0]["wallets"],
            wallet: target.name,
            baseUrl,
            signInHint: NOT_LINKED_MESSAGE,
            fetchImpl,
            ...(dependencies.now === undefined ? {} : { now: () => dependencies.now!().getTime() }),
          }),
        );
  const options: TasksClientOptions = {
    baseUrl,
    ...(token === undefined ? {} : { token }),
    fetch: publicNotFoundFetch(fetchImpl, baseUrl),
  };
  const injected = dependencies.tasks?.client;
  const client =
    typeof injected === "function"
      ? injected(options)
      : (injected ?? createHostedTasksClient(options));
  const pending = createPendingTransactions(getVapiPaths().directory);
  const readRpcFor =
    dependencies.tasks?.rpcFor ??
    createTasksRpcFor(config, {
      env,
      ...(dependencies.fetchImpl === undefined ? {} : { fetch: dependencies.fetchImpl }),
    });
  const chain =
    dependencies.tasks?.chain ??
    (publicOnly || target === undefined
      ? missingTasksChain
      : lazyTasksChain(
          async () => {
            const { account } = await unlockTarget(target, dependencies);
            return createTasksChain({
              client,
              account,
              trustedFactories: config.tasksEscrowFactoryOverrides,
              env,
              onV2UntrustedOverride: io.stderr,
              trustedDurations: config.tasksEscrowDurationOverrides,
              bindings: createScopeBindings(getVapiPaths().directory),
              ballotsHome: getVapiPaths().directory,
              rpcFor: createTasksRpcFor(config, {
                env,
                ...(dependencies.fetchImpl === undefined ? {} : { fetch: dependencies.fetchImpl }),
              }),
              pending,
              ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
              ...(dependencies.tasks?.sleep === undefined
                ? {}
                : { sleep: dependencies.tasks.sleep }),
            });
          },
          pending,
          target.address as SignedScopeTerms["self"],
        ));
  return {
    client,
    fetchImpl,
    limitsV2: (chainId, shape) => readTaskV2Limits({ chainId, shape, rpcFor: readRpcFor, env }),
    baseUrl,
    ...(target === undefined ? {} : { target }),
    ...(token === undefined ? {} : { token }),
    chain,
    pending,
    randomUUID: dependencies.tasks?.randomUUID ?? randomUUID,
    signInHint: NOT_LINKED_MESSAGE,
    sleep:
      dependencies.tasks?.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))),
  };
}

export async function taskRequest<T>(
  verb: string,
  route: TaskRoute,
  operation: () => Promise<T>,
): Promise<T> {
  return await mapped(() =>
    coreTaskRequest(verb, route, operation, {
      signInHint: NOT_LINKED_MESSAGE,
    }),
  );
}

export function taskStatusRefreshLines(id: string, result: object, confirmed = true): string[] {
  if (!("statusRefreshed" in result) || result.statusRefreshed !== false) return [];
  return [
    `${confirmed ? "The step is confirmed. " : ""}Task status could not be read. Run vapi task show ${id}.`,
  ];
}

export function taskOutput(
  io: CliIo,
  json: boolean,
  context: TaskContext,
  verb: string,
  value: object,
  lines: string[],
  verbatimFields?: object,
): void {
  value = normalizeTaskV2Outcomes(value);
  lines = [...lines, ...taskV2OutcomeLines(value)];
  if (json) {
    io.stdout(
      JSON.stringify({
        command: `task ${verb}`,
        ...(context.target === undefined ? {} : { wallet: context.target.name }),
        ...value,
        ...verbatimFields,
      }),
    );
    return;
  }
  if (context.target)
    io.stdout(
      `Wallet: ${context.target.name}${context.target.address ? ` (${context.target.address})` : ""}`,
    );
  for (const line of lines) io.stdout(line);
}

export function signedIn(context: TaskContext): WalletTarget {
  if (!context.token || !context.target)
    throw new TaskCommandError("not_signed_in", NOT_LINKED_MESSAGE);
  return context.target;
}

export function taskId(value: string | undefined, name = "id"): string {
  if (!value) throw new UsageError(`Missing <${name}>. Run vapi task --help.`);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value))
    throw new UsageError(`<${name}> must be a UUID.`);
  return value.toLowerCase();
}
