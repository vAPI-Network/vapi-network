import { readFile } from "node:fs/promises";
import { getVapiPaths, spendCapsForWallet } from "@vapi-network/core";
import { registeredAgentProfileSchema } from "@vapi-network/mcp";
import {
  claimPoolTask,
  executeTaskV2,
  taskShareLines,
  commitBountyEntryTask,
  withdrawBountyCommitmentTask,
  taskUsesV2,
  POOL_HUMAN_CHECK,
  isCodedTasksRefusal,
  taskSignInRefusal,
  taskV2Refusal,
  taskPolicyForWallet,
  taskV2ActionSchema,
  taskV2ConsentSchema,
  taskV2ProofSchema,
  taskV2StepSchema,
  taskV2IndexSchema,
  recoverTaskV2,
  requestAwardConsentTask,
  TaskOperationError,
  type TaskV2Action,
  type TaskV2Consent,
} from "@vapi-network/core/tasks";
import {
  signedIn,
  taskContext,
  taskId,
  taskIndexTimeout,
  taskOutput,
  taskStatusRefreshLines,
  waitAfterPoolAction,
} from "./task-context.js";
import { parseArguments, UsageError } from "../../args.js";
import { type CliDependencies, type CliIo } from "../../cli-context.js";
import { unlockTarget } from "../../wallet-session.js";

type Parsed = ReturnType<typeof parseArguments>;
/** The options of `claim` without --claimant, which submits the acting wallet's own claim. */
export const CLAIM_SUBMIT_OPTIONS = [
  "--proof",
  "--file",
  "--note",
  "--proof-json",
  "--invite-code",
] as const;
const CLAIM_PAY_OPTIONS = ["--claim", "--no-wait", "--timeout", "--yes"] as const;
const CLAIM_MODES =
  "Claim either pays a stored claim with --claimant <addr> [--claim <claimId>] [--no-wait] [--timeout 120s], or submits your own claim with --proof, --file, --note, --proof-json and --invite-code. The two do not mix.";
export async function taskV2Command(
  verb: string,
  id: string,
  parsed: Parsed,
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
  now: Date,
): Promise<number | undefined | null> {
  const submissionAction = verb === "submit" ? parsed.one("--action") : undefined;
  let proposalId: string | undefined;
  if (submissionAction !== undefined) {
    if (submissionAction !== "commit" && submissionAction !== "withdraw")
      throw new UsageError("Submit --action must be commit or withdraw.");
    if (
      parsed.has("--withdraw") ||
      parsed.many("--proof").length ||
      parsed.many("--file").length ||
      parsed.one("--duration") !== undefined
    )
      throw new UsageError(
        "Submit --action cannot be combined with --withdraw, --proof, --file or --duration.",
      );
    const raw = parsed.one("--proposal-id");
    if (raw !== undefined) {
      if (submissionAction !== "commit")
        throw new UsageError("--action withdraw does not take --proposal-id.");
      proposalId = taskId(raw, "proposalId");
    }
  }
  const explicit =
    [
      "milestone",
      "cancel",
      "claim",
      "close-rejected",
      "bump-consent-nonce",
      "prune-reviewer",
      "prune-reviewers",
    ].includes(verb) ||
    ["--worker", "--winners", "--action", "--index", "--operation"].some(
      (flag) => parsed.one(flag) !== undefined,
    );
  if (
    !explicit &&
    ![
      "fund",
      "refund",
      "deliver",
      "release",
      "dispute",
      "counter-evidence",
      "resolve-unmatched",
    ].includes(verb)
  )
    return null;
  // Without --claimant, claim submits the acting wallet's own claim instead of paying one.
  const claimSubmit = verb === "claim" && parsed.one("--claimant") === undefined;
  if (verb === "claim") {
    const given = (option: string) => parsed.one(option) !== undefined || parsed.has(option);
    if ((claimSubmit ? CLAIM_PAY_OPTIONS : CLAIM_SUBMIT_OPTIONS).some(given))
      throw new UsageError(CLAIM_MODES);
    if (claimSubmit && given("--proof-json") && ["--proof", "--file", "--note"].some(given))
      throw new UsageError(
        "Use --proof-json on its own or supply proof with --proof, --file and --note.",
      );
    if (claimSubmit && !CLAIM_SUBMIT_OPTIONS.slice(0, 4).some(given))
      throw new UsageError(
        `Claim needs proof: --proof, --file, --note or --proof-json. ${CLAIM_MODES}`,
      );
  }
  const context = await taskContext(parsed, io, dependencies);
  const target = signedIn(context);
  let poolFunding = false;
  if (!explicit) {
    const client = context.client;
    const versionClient =
      verb === "fund" && client.prepareV2
        ? {
            ...client,
            prepareV2: client.prepareV2,
            async getOrder(...args: Parameters<typeof client.getOrder>) {
              const view = await client.getOrder(...args);
              poolFunding = view.workOrder.terms?.shape === "pool";
              return view;
            },
          }
        : client;
    if (
      !(await taskUsesV2(
        { client: versionClient, signInHint: context.signInHint, pending: context.pending },
        id,
        verb,
      ))
    )
      return null;
  }
  const waitTimeout =
    (verb === "claim" && !claimSubmit) || poolFunding ? taskIndexTimeout(parsed, now) : undefined;
  if (verb === "status" && parsed.one("--operation")) {
    const operationId = parsed.one("--operation")!;
    const step = taskV2StepSchema.safeParse(parsed.one("--step"));
    if (!step.success) throw new UsageError("--step must be a hosted v2- operation step.");
    const result = await recoverTaskV2(context, {
      id,
      operationId,
      step: step.data,
      abandon: parsed.has("--abandon"),
    });
    io.stdout(
      json
        ? JSON.stringify({ command: "task status", ...result })
        : [
            `Operation ${operationId}: ${result.operation?.state ?? "abandoned"}.`,
            ...taskStatusRefreshLines(id, result, result.operation?.state === "confirmed"),
          ].join("\n"),
    );
    return;
  }
  if (verb === "award" && parsed.one("--action") !== undefined) {
    const worker = parsed.one("--worker");
    if (
      parsed.one("--action") !== "request-consent" ||
      !worker ||
      parsed.positionals[1] ||
      parsed.one("--winners") !== undefined
    )
      throw new UsageError("Award --action takes only request-consent, with --worker <address>.");
    const result = await requestAwardConsentTask(context, { id, provider: worker });
    if (json) {
      io.stdout(
        JSON.stringify({ command: "task award", wallet: target.name, ok: true, ...result }),
      );
      return;
    }
    const lines: string[] = [];
    if (result.outcome === "already-signed") {
      lines.push(`${result.providerAddress} already signed award consent for task ${id}.`);
    } else if (
      result.outcome &&
      result.outcome !== "requested" &&
      result.outcome !== "already-requested"
    ) {
      io.stdout(
        `Check award consent with vapi task show ${id}. The award window closes at ${result.validUntil}.`,
      );
      return;
    } else {
      const prefix = result.outcome === "already-requested" ? "You already asked" : "Asked";
      lines.push(
        `${prefix} ${result.providerAddress} to sign award consent for task ${id}.`,
        `They run vapi task sign ${id} --action award-consent.`,
      );
    }
    lines.push(
      `While consent is valid, award with vapi task award ${id} --worker ${result.providerAddress}.`,
      `Consent lasts up to 24 hours and never past the award cutoff. The award window closes at ${result.validUntil}.`,
    );
    io.stdout(lines.join("\n"));
    return;
  }
  let write: TaskV2Action | undefined, consent: TaskV2Consent | undefined;
  const index = () => {
    const raw = parsed.one("--index");
    const value = raw !== undefined && /^\d+$/u.test(raw) ? Number(raw) : NaN;
    if (!taskV2IndexSchema.safeParse(value).success)
      throw new UsageError("--index must be a zero-based milestone index from 0 to 4.");
    return value;
  };
  const proof = async (what = "delivery") => {
    const proofFile = parsed.one("--proof-json");
    if (proofFile) {
      try {
        return taskV2ProofSchema.parse(JSON.parse(await readFile(proofFile, "utf8")));
      } catch {
        throw new UsageError("--proof-json must contain a hosted ProofFill array.");
      }
    }
    const values: Array<{ preset: "link" | "file" | "text"; value: string }> = parsed
      .many("--proof")
      .map((value) => ({ preset: "link", value }));
    for (const path of [...parsed.many("--file"), ...parsed.many("--files")]) {
      const file = await context.client.uploadFile({
        fileName: path.split("/").at(-1)!,
        bytes: await readFile(path),
      });
      values.push({ preset: "file", value: file.file.sha256 });
    }
    const note = parsed.one("--note");
    if (note) values.push({ preset: "text", value: note });
    const result = taskV2ProofSchema.safeParse(values);
    if (!result.success)
      throw new UsageError(`Supply ${what} with --proof, --file, --note or --proof-json.`);
    return result.data;
  };
  if (claimSubmit) {
    const inviteCode = parsed.one("--invite-code");
    const result = await claimPoolTask(context, {
      id,
      // Runs after the order is confirmed as a pool, so files upload only for a pool.
      proof: () => proof("claim proof"),
      ...(inviteCode === undefined ? {} : { inviteCode }),
      unlock: async () => {
        const { account } = await unlockTarget(target, dependencies);
        return {
          address: account.address,
          signMessage: (message) => account.signMessage({ message }),
        };
      },
    }).catch((error: unknown) => {
      if (error instanceof TaskOperationError && error.code === "proof_requirements_not_met")
        throw new TaskOperationError(
          error.code,
          `${error.message} For labeled proof, use --proof-json with the required labels.`,
        );
      throw error;
    });
    taskOutput(io, json, context, verb, result, [
      `Submitted a claim on pool ${id}. The pool's verifier reviews it and pays an approved claim.`,
    ]);
    return;
  }
  try {
    if (verb === "milestone") {
      const action = parsed.positionals[1];
      write = taskV2ActionSchema.parse({
        action,
        i: index(),
        ...(action === "submit" ? { proof: await proof() } : {}),
        ...(action === "reject" ? { reason: parsed.one("--reason") } : {}),
      });
      if (!["submit", "approve", "reject", "finalize", "close-rejected"].includes(action!))
        throw new UsageError(
          "Milestone action must be submit, approve, reject, finalize or close-rejected.",
        );
    } else if (verb === "close-rejected") {
      write = taskV2ActionSchema.parse({ action: verb, i: index() });
    } else if (verb === "bump-consent-nonce") {
      write = taskV2ActionSchema.parse({ action: verb, newNonce: parsed.one("--new-nonce") });
    } else if (verb === "prune-reviewer") {
      write = taskV2ActionSchema.parse({ action: verb, reviewer: parsed.one("--reviewer") });
    } else if (verb === "prune-reviewers") {
      write = taskV2ActionSchema.parse({
        action: verb,
        reviewers: parsed.one("--reviewers")?.split(","),
      });
    } else if (verb === "cancel") {
      const scope = parsed.positionals[1];
      if (!["offer", "remainder", "expire", "pool"].includes(scope!))
        throw new UsageError("Cancel scope must be offer, remainder, expire or pool.");
      write = taskV2ActionSchema.parse({
        action: scope === "expire" ? "expire" : scope === "pool" ? "close" : `cancel-${scope}`,
      });
    } else if (verb === "award") {
      if (
        parsed.positionals[1] ||
        Boolean(parsed.one("--worker")) === Boolean(parsed.one("--winners"))
      )
        throw new UsageError(
          "Award requires exactly one of --worker or --winners, or a V1 proposalId.",
        );
      write = taskV2ActionSchema.parse(
        parsed.one("--worker")
          ? { action: "award", worker: parsed.one("--worker") }
          : { action: "award-bounty", winners: parsed.one("--winners")!.split(",") },
      );
    } else if (verb === "sign") {
      const action = parsed.one("--action");
      if (action === "bump-consent-nonce")
        write = taskV2ActionSchema.parse({ action, newNonce: parsed.one("--new-nonce") });
      else
        consent = taskV2ConsentSchema.parse({
          action,
          ...(action === "split-consent"
            ? { i: index(), toWorker: parsed.one("--to-worker") }
            : {}),
        });
    } else if (verb === "claim")
      write = taskV2ActionSchema.parse({
        action: "pay-claim",
        claimant: parsed.one("--claimant"),
        ...(parsed.one("--claim") !== undefined ? { claim: parsed.one("--claim") } : {}),
      });
    else if (["dispute", "counter-evidence", "resolve-unmatched"].includes(verb)) {
      const action = verb === "dispute" ? (parsed.one("--action") ?? "raise") : verb;
      write = taskV2ActionSchema.parse({
        action: action === "raise" ? "raise-dispute" : action,
        i: index(),
        ...(action === "raise" || action === "counter-evidence"
          ? { evidence: parsed.one("--evidence") }
          : {}),
        ...(action === "split" ? { toWorker: parsed.one("--to-worker") } : {}),
      });
    } else if (verb === "deliver" || verb === "release") {
      const view = await context.client.getOrder(id);
      if (view.workOrder.terms?.milestones?.length !== 1)
        throw new UsageError(
          "Use vapi task milestone --index for a task with multiple milestones.",
        );
      write = taskV2ActionSchema.parse({
        action: verb === "deliver" ? "submit" : parsed.has("--finalize") ? "finalize" : "approve",
        i: 0,
        ...(verb === "deliver" ? { proof: await proof() } : {}),
      });
    } else if (submissionAction === undefined) write = taskV2ActionSchema.parse({ action: verb });
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (isCodedTasksRefusal(error))
      throw taskSignInRefusal(verb, error, context.signInHint) ?? taskV2Refusal(error);
    throw new UsageError(
      `Invalid V2 ${verb} arguments: ${error instanceof Error ? error.message : "invalid input"}`,
    );
  }
  const policy = await taskPolicyForWallet({
    directory: getVapiPaths().directory,
    wallet: target.name,
    schema: registeredAgentProfileSchema,
    warn: io.stderr,
  });
  let result: Awaited<ReturnType<typeof executeTaskV2>>;
  try {
    const input = {
      id,
      policy,
      caps: await spendCapsForWallet(target.store, target.name),
      wallet: target.name,
      ledgerPath: getVapiPaths().ledger,
      approval: { granted: parsed.has("--yes") },
      onMoney: (money: { line: string }) => io.stderr(money.line),
    };
    result =
      submissionAction === "commit"
        ? await commitBountyEntryTask(context, {
            ...input,
            ...(proposalId === undefined ? {} : { proposalId }),
          })
        : submissionAction === "withdraw"
          ? await withdrawBountyCommitmentTask(context, input)
          : await executeTaskV2(context, {
              ...input,
              ...(write ? { write } : {}),
              ...(consent ? { consent } : {}),
            });
  } catch (error) {
    if (
      !explicit &&
      error instanceof Error &&
      "code" in error &&
      ["v1_order", "v2_writes_disabled"].includes(String(error.code))
    ) {
      // A saved pool choice (including false) cannot be verified by V1 funding.
      if (verb === "fund" && (await context.pending?.preparation(id, POOL_HUMAN_CHECK)))
        throw error;
      return null;
    }
    throw error;
  }
  const wait =
    waitTimeout &&
    !parsed.has("--no-wait") &&
    result.ok &&
    "operation" in result &&
    result.operation?.state === "confirmed"
      ? await waitAfterPoolAction(context, io, dependencies, {
          orderId: id,
          ...waitTimeout,
          ...(write?.action === "pay-claim"
            ? {
                payout: {
                  claimant: write.claimant,
                  transactionHash: result.operation.transactionHash,
                },
              }
            : {}),
        })
      : undefined;
  io.stdout(
    json
      ? JSON.stringify({
          command: `task ${verb}`,
          wallet: target.name,
          ...result,
          ...(wait ? { wait } : {}),
        })
      : result.ok
        ? `Hosted ${"operation" in result ? (result.operation?.state ?? "pending") : "consent"} for task ${id}.`
        : `Task action refused: ${"reason" in result ? result.reason : "approval required"}.`,
  );
  if (!json && verb === "release" && result.ok && "share" in result)
    for (const line of taskShareLines(result.share)) io.stdout(line);
  if (!json) for (const line of taskStatusRefreshLines(id, result)) io.stdout(line);
  return result.ok ? undefined : "approval" in result ? 3 : 2;
}
