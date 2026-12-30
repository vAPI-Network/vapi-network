import { randomUUID } from "node:crypto";

import {
  registryUrlFromDiscovery,
  type getVapiPaths,
  type SecretStore,
  type SpendCaps,
  type VapiConfig,
  type VapiPaymentAccount,
  type WalletStore,
} from "@vapi-network/core";
import {
  answerTask,
  askTask,
  awardTask,
  checkinInputSchema,
  claimPoolTask,
  commitBountyEntryTask,
  createOrderInputSchema,
  createPendingTransactions,
  createTaskV2Executor,
  createTasksRpcFor,
  executeTaskV2,
  isV2ResolverAction,
  messageTask,
  missingTasksChain,
  poolClaimsTask,
  postTask,
  prepareTaskPost,
  proposeTask,
  publicNotFoundFetch,
  questionsTask,
  readTaskV2Limits,
  replyTask,
  requestAwardConsentTask,
  requireTaskMethod,
  resolveTaskBearer,
  searchTasks,
  shareTask,
  showTask,
  submitTask,
  TaskInputError,
  TaskOperationError,
  taskPolicyForWallet,
  taskRequest,
  taskStatus,
  taskV2ActionSchema,
  taskV2ConsentSchema,
  threadTask,
  type TaskOperationContext,
  type TaskPostOptions,
  type TaskUnlock,
  type TaskV2ExecutionInput,
  type TaskV2LimitsReader,
  type TasksClient,
  type V2_RESOLVER_ACTIONS,
} from "@vapi-network/core/tasks";
import { createHostedTasksClient, registeredAgentProfileSchema } from "@vapi-network/mcp";

const signInHint = "Not linked to a vAPI account. Run vapi login.";

type Bound<Operation> = Operation extends (
  context: TaskOperationContext,
  ...args: infer Args
) => infer Result
  ? (...args: Args) => Result
  : never;

type InputOf<Operation extends (context: never, input: never) => unknown> =
  Parameters<Operation>[1];

type PostInput = InputOf<typeof postTask>;
type PostOptions = TaskPostOptions &
  Pick<
    PostInput["order"],
    "title" | "description" | "invitedProviderAddress" | "listingDeliveryTimeSeconds"
  > &
  Partial<Pick<PostInput["order"], "policyFamily">> &
  Pick<PostInput, "draft" | "maxAwards" | "webhook" | "onFeeUnavailable"> & {
    market?: Omit<NonNullable<PostInput["order"]["market"]>, "budget" | "deadlineAt">;
  };
type ExpectedFunding = Required<
  Pick<TaskV2ExecutionInput, "expectedGrossBaseUnits" | "expectedClaimsCloseAt">
>;
type PostResult = Awaited<ReturnType<typeof postTask>>;
type SavedDraftResult = Extract<PostResult, { action: "draft_saved" }>;
type ExecuteInput = Pick<
  TaskV2ExecutionInput,
  "id" | "expectedGrossBaseUnits" | "expectedClaimsCloseAt" | "expectedRequireHuman"
> & {
  approve?: boolean;
} & (
    | {
        write: Exclude<
          NonNullable<TaskV2ExecutionInput["write"]>,
          { action: (typeof V2_RESOLVER_ACTIONS)[number] }
        >;
        consent?: never;
      }
    | { write?: never; consent: NonNullable<TaskV2ExecutionInput["consent"]> }
  );

type PendingResult = Awaited<ReturnType<NonNullable<TasksClient["pending"]>>>;
type CheckinBody = Parameters<NonNullable<TasksClient["checkin"]>>[1];

export type VapiTasks = {
  search: Bound<typeof searchTasks>;
  show(input: Omit<InputOf<typeof showTask>, "signedIn">): ReturnType<typeof showTask>;
  status(input: Omit<InputOf<typeof taskStatus>, "signedIn">): ReturnType<typeof taskStatus>;
  pending(input?: {
    role?: PendingResult["pendingActions"][number]["role"];
  }): Promise<PendingResult>;
  checkin(
    input: { id: Parameters<NonNullable<TasksClient["checkin"]>>[0] } & Omit<CheckinBody, "note"> &
      Partial<Pick<CheckinBody, "note">>,
  ): ReturnType<NonNullable<TasksClient["checkin"]>>;
  /** A saved draft has nothing to fund, so only a published task carries `expected`. */
  post(
    input: PostOptions,
  ): Promise<
    SavedDraftResult | (Exclude<PostResult, SavedDraftResult> & { expected: ExpectedFunding })
  >;
  propose(input: Omit<InputOf<typeof proposeTask>, "unlock">): ReturnType<typeof proposeTask>;
  submit(input: Omit<InputOf<typeof submitTask>, "unlock">): ReturnType<typeof submitTask>;
  /** Commits this wallet's stored bounty entry on chain. Only a committed entry can win. */
  commitEntry(
    input: Pick<InputOf<typeof commitBountyEntryTask>, "id" | "proposalId">,
  ): ReturnType<typeof commitBountyEntryTask>;
  claim(input: Omit<InputOf<typeof claimPoolTask>, "unlock">): ReturnType<typeof claimPoolTask>;
  poolClaims(
    input: Omit<InputOf<typeof poolClaimsTask>, "retryWith">,
  ): ReturnType<typeof poolClaimsTask>;
  award: Bound<typeof awardTask>;
  requestAwardConsent: Bound<typeof requestAwardConsentTask>;
  message: Bound<typeof messageTask>;
  thread: Bound<typeof threadTask>;
  questions: Bound<typeof questionsTask>;
  ask: Bound<typeof askTask>;
  answer: Bound<typeof answerTask>;
  reply: Bound<typeof replyTask>;
  share: Bound<typeof shareTask>;
  execute(input: ExecuteInput): ReturnType<typeof executeTaskV2>;
};

type TasksOptions = {
  wallets: WalletStore;
  wallet: string;
  address: VapiPaymentAccount["address"];
  config: VapiConfig;
  secrets: SecretStore;
  env: NodeJS.ProcessEnv;
  paths: Pick<ReturnType<typeof getVapiPaths>, "directory" | "ledger">;
  fetchImpl: typeof fetch;
  fetch?: typeof fetch;
  account: () => Promise<VapiPaymentAccount>;
  requireAccountLink: () => Promise<void>;
  currentSpendCaps: () => Promise<SpendCaps>;
  injected: boolean;
};

export function createVapiTasks(options: TasksOptions): VapiTasks {
  const { wallets, wallet, address, config, secrets, env, paths, fetchImpl, injected } = options;
  const signingAddress = address.toLowerCase();
  const now = () => new Date();

  function initialize() {
    const baseUrl = registryUrlFromDiscovery(config.marketplaceDiscoveryUrl, env);
    const pending = createPendingTransactions(paths.directory);
    const rpcFor = createTasksRpcFor(config, {
      env,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    const limitsV2: TaskV2LimitsReader = (chainId, shape) =>
      readTaskV2Limits({ chainId, shape, rpcFor, env });
    return {
      baseUrl,
      pending,
      rpcFor,
      limitsV2,
      fetch: publicNotFoundFetch(fetchImpl, baseUrl),
    };
  }

  let shared: ReturnType<typeof initialize> | undefined;

  async function recordedAddress(): Promise<VapiPaymentAccount["address"]> {
    const address = await wallets.readAddress(wallet).catch(() => undefined);
    if (address === undefined || !/^0x[0-9a-fA-F]{40}$/u.test(address))
      throw new TaskOperationError(
        "wallet_address_missing",
        `Cannot read the address of wallet ${wallet}.`,
      );
    return address as VapiPaymentAccount["address"];
  }

  async function checkWalletAddress(subject: string) {
    if ((await recordedAddress()).toLowerCase() !== signingAddress)
      throw new TaskOperationError(
        "wallet_address_mismatch",
        `The ${subject} address differs from the recorded address of wallet ${wallet}.`,
      );
  }

  const checkSigningAddress = () => checkWalletAddress("signing account");

  async function context(mode: "public" | "read" | "signed") {
    shared ??= initialize();
    const { baseUrl, pending, rpcFor, limitsV2, fetch } = shared;
    if (mode === "signed" && injected) await options.requireAccountLink();
    else await wallets.reload();

    let token: string | undefined;
    if (mode !== "public" && wallets.entry(wallet)?.link !== undefined) {
      const subject = injected ? "injected account" : "client wallet";
      await checkWalletAddress(subject);
      token = await resolveTaskBearer({
        secrets,
        wallets,
        wallet,
        baseUrl,
        signInHint,
        fetchImpl,
        now: () => now().getTime(),
      });
      if (token !== undefined) await checkWalletAddress(subject);
    }
    if (mode === "signed" && token === undefined)
      throw new TaskOperationError("not_signed_in", signInHint);

    const client = createHostedTasksClient({
      baseUrl,
      fetch,
      ...(token === undefined ? {} : { token }),
    });
    const signingAccount = async () => {
      await checkSigningAddress();
      const account = await options.account();
      await checkSigningAddress();
      if (account.address.toLowerCase() !== signingAddress)
        throw new TaskOperationError(
          "wallet_address_mismatch",
          `The signing account address differs from the recorded address of wallet ${wallet}.`,
        );
      return account;
    };
    const unlock: TaskUnlock = async () => {
      const account = await signingAccount();
      return {
        address: account.address,
        signMessage: (message) => account.signMessage({ message }),
      };
    };
    const chain =
      token === undefined
        ? missingTasksChain
        : {
            ...missingTasksChain,
            available: true,
            signingAddress: address,
            executeV2: createTaskV2Executor({
              client,
              account: { address },
              resolveV2Signer: signingAccount,
              trustedDurations: config.tasksEscrowDurationOverrides,
              env,
              rpcFor,
              pending,
              now,
              onV2UntrustedOverride: (message) => process.stderr.write(`${message}\n`),
            }),
          };
    return {
      client,
      chain,
      limitsV2,
      pending,
      baseUrl,
      randomUUID,
      signInHint,
      token,
      address,
      unlock,
      checkSigningAddress,
    };
  }

  const acting = () => context("signed");

  /** The local controls for every signed V2 step. Callers never supply these. */
  const localControls = async () => ({
    policy: await taskPolicyForWallet({
      directory: paths.directory,
      wallet,
      schema: registeredAgentProfileSchema,
    }),
    caps: await options.currentSpendCaps(),
    wallet,
    ledgerPath: paths.ledger,
  });

  return {
    async search(input) {
      return await searchTasks(await context("public"), input);
    },
    async show({ id }) {
      const ctx = await context("read");
      return await showTask(ctx, { id, signedIn: ctx.token !== undefined });
    },
    async status({ id }) {
      const ctx = await context("read");
      return await taskStatus(ctx, { id, signedIn: ctx.token !== undefined });
    },
    async pending(input = {}) {
      const ctx = await acting();
      const result = await taskRequest(
        "pending",
        "pending",
        () => requireTaskMethod(ctx.client, "pending")(),
        ctx,
      );
      return {
        pendingActions: input.role
          ? result.pendingActions.filter((item) => item.role === input.role)
          : result.pendingActions,
      };
    },
    async checkin({ id, status, note, link }) {
      const ctx = await acting();
      const body = checkinInputSchema.parse({
        status,
        note: note ?? status.replaceAll("-", " "),
        link,
      });
      return await taskRequest(
        "checkin",
        "checkin",
        () =>
          requireTaskMethod(ctx.client, "checkin")(id, body, { idempotencyKey: ctx.randomUUID() }),
        ctx,
      );
    },
    async post(input) {
      const { market } = input;
      if (market && ("budget" in market || "deadlineAt" in market))
        throw new TaskInputError("Set the budget and deadline through the posting terms.");
      if (
        (market?.intake !== undefined &&
          input.intake !== undefined &&
          market.intake !== input.intake) ||
        (market?.maxAwards !== undefined &&
          input.maxAwards !== undefined &&
          market.maxAwards !== input.maxAwards)
      )
        throw new TaskInputError("Conflicting market intake or award count.");
      const intake = input.intake ?? market?.intake;
      const maxAwards = input.maxAwards ?? market?.maxAwards;
      const { audience, proofKinds } = market ?? {};
      const prepared = prepareTaskPost({ ...input, intake }, now());
      const includeTerms =
        input.shape !== undefined || input.milestones || input.proofSpec || input.checkin;
      const order = createOrderInputSchema.parse({
        title: input.title,
        description: input.description,
        policyFamily: input.policyFamily ?? "general-digital",
        ...(includeTerms ? prepared.terms : {}),
        invitedProviderAddress: input.invitedProviderAddress,
        listingDeliveryTimeSeconds: input.listingDeliveryTimeSeconds,
        market: {
          ...(intake === undefined ? {} : { intake }),
          ...(maxAwards === undefined ? {} : { maxAwards }),
          ...(audience === undefined ? {} : { audience }),
          ...(proofKinds === undefined ? {} : { proofKinds }),
        },
      });
      const result = await postTask(await acting(), {
        order,
        amount: prepared.amount,
        deadlineAt: prepared.deadlineAt,
        intake,
        maxAwards,
        ...(input.draft === undefined ? {} : { draft: input.draft }),
        webhook: input.webhook,
        onFeeUnavailable: input.onFeeUnavailable,
      });
      if ("action" in result) return result;
      // A legacy submissions post uses the market's award count as its bounty winner count.
      const expectedGrossBaseUnits =
        !includeTerms && intake === "submissions"
          ? prepared.escrowAmount * BigInt(maxAwards ?? 1)
          : prepared.escrowAmount;
      return {
        ...result,
        expected: {
          expectedGrossBaseUnits,
          expectedClaimsCloseAt: prepared.terms.claimsCloseAt ?? null,
        },
      };
    },
    async propose(input) {
      const ctx = await acting();
      return await proposeTask(ctx, { ...input, unlock: ctx.unlock });
    },
    async submit(input) {
      const ctx = await acting();
      return await submitTask(ctx, {
        ...input,
        ...(input.withdraw && !input.proposalId && input.address === undefined
          ? { address: ctx.address }
          : {}),
        unlock: ctx.unlock,
      });
    },
    async commitEntry({ id, proposalId }) {
      const ctx = await acting();
      const { executeV2 } = ctx.chain;
      // Core takes no signing hook for entry writes, and a saved transaction is sent again
      // without a new signature. Recheck the wallet here, as `execute` does.
      const chain = {
        ...ctx.chain,
        ...(executeV2 && {
          executeV2: (step: Parameters<typeof executeV2>[0]) =>
            executeV2({ ...step, beforeSigning: ctx.checkSigningAddress }),
        }),
      };
      return await commitBountyEntryTask(
        { ...ctx, chain },
        {
          id,
          address: ctx.address,
          ...(proposalId === undefined ? {} : { proposalId }),
          ...(await localControls()),
        },
      );
    },
    async claim(input) {
      const ctx = await acting();
      return await claimPoolTask(ctx, { ...input, unlock: ctx.unlock });
    },
    async poolClaims(input) {
      return await poolClaimsTask(await acting(), {
        now,
        ...input,
        retryWith: "pass timeoutMs to wait",
      });
    },
    async award(input) {
      return await awardTask(await acting(), input);
    },
    async requestAwardConsent(input) {
      return await requestAwardConsentTask(await acting(), input);
    },
    async message(input) {
      return await messageTask(await acting(), input);
    },
    async thread(input) {
      return await threadTask(await acting(), input);
    },
    async questions(id) {
      return await questionsTask(await context("public"), id);
    },
    async ask(id, input) {
      return await askTask(await acting(), id, input);
    },
    async answer(id, questionId, input) {
      return await answerTask(await acting(), id, questionId, input);
    },
    async reply(id, questionId, input) {
      return await replyTask(await acting(), id, questionId, input);
    },
    async share(input) {
      return await shareTask(await acting(), input);
    },
    async execute(input) {
      const { write, consent } = input;
      if ((write === undefined) === (consent === undefined))
        throw new TaskInputError("Pass exactly one of write or consent.");
      const action = write === undefined ? consent : { ...write };
      if (action && isV2ResolverAction(action))
        throw new TaskInputError("Use runTaskV2Jury and runTaskV2Vote for jury and vote actions.");
      const step =
        write === undefined
          ? { consent: taskV2ConsentSchema.parse(action) }
          : { write: taskV2ActionSchema.parse(action) };
      const ctx = await acting();
      return await executeTaskV2(ctx, {
        id: input.id,
        write: step.write,
        consent: step.consent,
        ...(input.expectedGrossBaseUnits === undefined
          ? {}
          : { expectedGrossBaseUnits: input.expectedGrossBaseUnits }),
        ...(input.expectedClaimsCloseAt === undefined
          ? {}
          : { expectedClaimsCloseAt: input.expectedClaimsCloseAt }),
        ...(input.expectedRequireHuman === undefined
          ? {}
          : { expectedRequireHuman: input.expectedRequireHuman }),
        approval: { granted: input.approve === true },
        beforeSigning: ctx.checkSigningAddress,
        ...(await localControls()),
      });
    },
  };
}
