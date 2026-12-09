/**
 * One Tasks operation context for a named local wallet, built from public
 * exports only. It mirrors what `vapi task` does in packages/cli/src/task.ts
 * (taskContext) and packages/cli/src/task-v2.ts: config, wallet store, the
 * `vapi login` bearer, the hosted client, the local chain signer, the pending
 * transaction journal, and the policy and caps that executeTaskV2 checks
 * before it signs.
 *
 * Two CLI pieces are internal and are replaced here on purpose:
 * - The CLI derives the registry from the configured discovery URL
 *   (registryBaseUrl in packages/cli/src/publish-cli.ts). This uses
 *   resolveRegistryUrl: VAPI_REGISTRY_URL, then https://api.vapinetwork.ai.
 * - The CLI unlocks the wallet lazily inside the chain adapter. This unlocks it
 *   up front, and only when the step signs (`sign: true`).
 * The plain HTTP client cannot post and fund in one call (that is the hosted
 * adapter in @vapi-network/mcp), so the SDK examples post, then fund. Agent
 * profiles are read with core's agentProfileSchema; the CLI uses the MCP
 * package's registeredAgentProfileSchema, which accepts the same tools today.
 */
import { randomUUID } from "node:crypto";

import {
  WalletStore,
  agentProfileSchema,
  createPublicFetch,
  getVapiPaths,
  loadConfig,
  resolvePassphrase,
  resolveRegistryUrl,
  secretStore,
  spendCapsForWallet,
} from "@vapi-network/core";
import {
  createPendingTransactions,
  createScopeBindings,
  createTasksChain,
  createTasksClient,
  createTasksRpcFor,
  executeTaskV2,
  missingTasksChain,
  postTask,
  prepareTaskPost,
  publicNotFoundFetch,
  readTaskV2Limits,
  readTasksReadiness,
  requireTasksAvailable,
  resolveTaskBearer,
  taskPolicyForWallet,
  taskPostFundingRecovery,
  type TaskOperationContext,
  type TaskPostOptions,
  type TaskV2ExecutionInput,
} from "@vapi-network/core/tasks";

export type TasksSession = Awaited<ReturnType<typeof openTasks>>;

/** Opens the Tasks context for `wallet` (a name from `vapi accounts`). */
export async function openTasks(wallet: string, options: { sign?: boolean } = {}) {
  const env = process.env;
  const paths = getVapiPaths();
  const config = await loadConfig(paths.config, env, { notice: console.error });
  const baseUrl = resolveRegistryUrl(env);
  // Every request goes through the network guard, as in the CLI.
  const fetchImpl = createPublicFetch({ allowPrivateNetwork: config.allowPrivateNetwork ?? false });

  const secrets = secretStore({ home: paths.directory, env });
  const store = await WalletStore.open(paths.directory, { secrets, env });
  const { name } = store.resolve({ name: wallet });
  const address = await store.readAddress(name);

  const token = await resolveTaskBearer({
    secrets,
    wallets: store,
    wallet: name,
    baseUrl,
    signInHint: `Run vapi login --account ${name}.`,
    fetchImpl,
  });
  if (!token) throw new Error(`Wallet ${name} is not signed in. Run vapi login --account ${name}.`);

  const client = createTasksClient({
    baseUrl,
    token,
    fetch: publicNotFoundFetch(fetchImpl, baseUrl),
  });
  const pending = createPendingTransactions(paths.directory);
  const rpcFor = createTasksRpcFor(config, { env });

  let chain = missingTasksChain;
  if (options.sign) {
    // Vault accounts unlock with the device key; a legacy keystore needs its passphrase.
    const passphrase = (await store.hasVaultAccount(name))
      ? ""
      : (await resolvePassphrase(name)).passphrase;
    chain = createTasksChain({
      client,
      account: await store.unlock(name, passphrase),
      rpcFor,
      pending,
      env,
      onV2UntrustedOverride: console.error,
      bindings: createScopeBindings(paths.directory),
      ballotsHome: paths.directory,
      ...(config.tasksEscrowFactoryOverrides
        ? { trustedFactories: config.tasksEscrowFactoryOverrides }
        : {}),
      ...(config.tasksEscrowDurationOverrides
        ? { trustedDurations: config.tasksEscrowDurationOverrides }
        : {}),
    });
  }

  const context: TaskOperationContext = {
    client,
    chain,
    pending,
    baseUrl,
    randomUUID,
    signInHint: `Run vapi login --account ${name}.`,
    limitsV2: (chainId, shape) => readTaskV2Limits({ chainId, shape, rpcFor, env }),
  };

  /**
   * Runs one V2 write or consent with the wallet's task policy and spend caps,
   * as `vapi task` does. Approval above the threshold is granted only with APPROVE=1.
   */
  async function execute(
    step: Pick<
      TaskV2ExecutionInput,
      "id" | "write" | "consent" | "expectedGrossBaseUnits" | "expectedClaimsCloseAt"
    >,
  ) {
    return await executeTaskV2(context, {
      ...step,
      policy: await taskPolicyForWallet({
        directory: paths.directory,
        wallet: name,
        schema: agentProfileSchema,
        warn: console.error,
      }),
      caps: await spendCapsForWallet(store, name),
      wallet: name,
      ledgerPath: paths.ledger,
      approval: { granted: env.APPROVE === "1" },
      onMoney: (money) => console.error(money.line),
    });
  }

  /** The explorer link vAPI reports for this deployment, BaseScan by default. */
  async function txLink(hash: string | null | undefined) {
    if (!hash) return undefined;
    const explorer = await client
      .deployment()
      .then((deployment) => deployment.explorerUrl)
      .catch(() => null);
    return `${(explorer ?? "https://basescan.org").replace(/\/+$/u, "")}/tx/${hash}`;
  }

  return { context, client, wallet: name, address, execute, txLink };
}

/** Prints one line for a step result, with the explorer link when it sent a transaction. */
export async function report(
  session: TasksSession,
  done: string,
  result: Awaited<ReturnType<TasksSession["execute"]>>,
  retry = "rerun this step with APPROVE=1",
) {
  if (!result.ok) {
    const why =
      "reason" in result ? `policy refused it (${result.reason})` : `it needs approval; ${retry}`;
    console.log(`Nothing was signed: ${why}.`);
    process.exitCode = "reason" in result ? 2 : 3;
    return;
  }
  const hash = "operation" in result ? result.operation?.transactionHash : undefined;
  const link = await session.txLink(hash);
  console.log(link ? `${done} ${link}` : done);
}

/**
 * `vapi task post --fund` in two SDK calls: post the terms (moves no money), then fund the
 * new task with the local wallet. A failed funding leaves the task posted: fund it, never post again.
 */
export async function postAndFund(
  session: TasksSession,
  input: { title: string; brief: string; terms: TaskPostOptions },
) {
  const prepared = prepareTaskPost(input.terms, new Date());
  // `vapi task post --fund` refuses before the order exists while vAPI reports Tasks as
  // paused; do the same, so a pause never leaves an unfunded order behind.
  const readiness = await readTasksReadiness(session.client);
  requireTasksAvailable("fund", readiness, "Nothing was posted or signed and no money moved.");
  // postTask reads the deployment again; hand it the one just checked, so a pause that
  // starts between the two reads cannot slip through.
  const checked = { ...session.client, deployment: async () => readiness! };
  const posted = await postTask(
    { ...session.context, client: checked },
    {
      order: {
        title: input.title,
        description: input.brief,
        policyFamily: "general-digital",
        ...prepared.terms,
      },
      amount: prepared.amount,
      deadlineAt: prepared.deadlineAt,
    },
  );
  const id = posted.result.workOrder.id;
  console.log(`Posted ${prepared.terms.shape} ${id}: ${posted.money.line}. No money moved yet.`);
  try {
    const funded = await session.execute({
      id,
      write: { action: "fund" },
      expectedGrossBaseUnits: prepared.escrowAmount,
      expectedClaimsCloseAt: prepared.terms.claimsCloseAt ?? null,
    });
    // The order exists now: a retry funds it, it never posts again.
    const fund = `vapi task fund ${id} --account ${session.wallet}`;
    await report(session, `Funded ${id}.`, funded, `fund it with ${fund} --yes, do not post again`);
    if (!funded.ok && "reason" in funded)
      console.log(`Task ${id} is posted but not funded. Do not post again. Next: ${fund}`);
  } catch (error) {
    const { next } = taskPostFundingRecovery(error, id);
    console.log(
      `Posted ${id}, but funding did not finish. Do not post again. Next: ${next.command}`,
    );
    throw error;
  }
  return id;
}

/** Reads a required command-line argument or stops with the usage line. */
export function arg(index: number, name: string, usage: string): string {
  const value = process.argv[index];
  if (!value) {
    console.error(`Missing ${name}.\n${usage}`);
    process.exit(1);
  }
  return value;
}

/** Reads a wallet name from the environment, for example POSTER_ACCOUNT. */
export function account(variable: "POSTER_ACCOUNT" | "WORKER_ACCOUNT"): string {
  const value = process.env[variable]?.trim();
  if (!value) throw new Error(`Set ${variable} to a wallet name from vapi accounts.`);
  return value;
}
