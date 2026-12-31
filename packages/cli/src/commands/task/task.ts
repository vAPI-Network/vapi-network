import { readFile } from "node:fs/promises";

import { getVapiPaths, loadConfig, spendCapsForWallet } from "@vapi-network/core";
import {
  checkSubmitInput,
  executeTaskV2,
  taskUsesV2,
  TaskOperationError,
  taskV2PreparedSchema,
  autoReleaseDecision,
  awardTask,
  cachedMoneyClient,
  createScopeBindings,
  deliverTaskOperation,
  disputeTaskOperation,
  counterEvidenceTaskOperation,
  resolveUnmatchedTaskOperation,
  fundTaskOperation,
  fundTaskWithX402,
  requireTaskMethod,
  formatBaseUnitsUsd,
  isTaskUsdcAsset,
  messageTask,
  questionsTask,
  askTask,
  answerTask,
  replyTask,
  askTaskInputSchema,
  answerTaskInputSchema,
  replyTaskInputSchema,
  nextTaskEvents,
  parseUsdToBaseUnits,
  postTask,
  POOL_OPEN_CHECKS,
  type PoolClaimsResponse,
  poolClaimsTask,
  prepareTaskPost,
  taskPostCategoryFields,
  taskPostCategorySchema,
  TASK_POST_WARNING_TEXT,
  parseTaskMilestone,
  parseTaskProof,
  checkinInputSchema,
  taskEventLine,
  proposeTask,
  readTaskFile as readCoreTaskFile,
  refundTaskOperation,
  releaseTask,
  releaseTaskOperation,
  searchTasks,
  showTask,
  shareTask,
  taskShareLines,
  signTaskScope,
  submitTask,
  taskEventState,
  taskMoney,
  taskMoneySnapshot,
  taskPolicyForWallet,
  taskPostFundingRecovery,
  taskStateMatches,
  taskStatus,
  threadTask,
  waitForMilestone,
  proposalDurationSeconds,
  TASK_LIMITS,
  TASK_WATCH_STATES,
  TASKS_CLIENT_VERBS,
  TaskDurationConflictError,
  TasksScopeCreationError,
  type TasksClient,
  type SubmissionProof,
  type UploadFileInput,
  type CreateOrderInput,
  type TaskMoney,
  type TaskQuestion,
  type SignedScopeTerms,
  validTaskBrief,
  terminalText,
} from "@vapi-network/core/tasks";
import { TASK_V2_JURY_RULES, TASK_V2_REVIEWER_GUIDANCE } from "@vapi-network/core/tasks";
import { registeredAgentProfileSchema } from "@vapi-network/mcp";
import { parseArguments, UsageError } from "../../args.js";
import {
  getEnvironment,
  getLinePrompt,
  type CliDependencies,
  type CliIo,
} from "../../cli-context.js";
import { unlockTarget } from "../../wallet-session.js";
import { downloadPoolClaimFile, downloadPoolClaims } from "./task-claim-media.js";
import {
  TaskCommandError,
  mapTaskError,
  mapped,
  parseTaskDuration,
  signedIn,
  taskContext,
  taskId,
  taskIndexTimeout,
  taskOutput,
  taskRequest,
  taskStatusRefreshLines,
  waitAfterPoolAction,
  type TaskContext,
} from "./task-context.js";

import { CLAIM_SUBMIT_OPTIONS, taskV2Command } from "./task-v2.js";
import { TASK_JURY_VERBS, taskJuryCommand } from "./task-jury.js";
import {
  TASK_PROVIDER_OPTIONS,
  TASK_PROVIDER_VERBS,
  taskProviderCommand,
} from "./task-provider.js";
import { TASK_POOL_ACCESS_OPTIONS, taskPoolAccessCommand } from "./task-pool-access.js";

// Only submit and award have a shorter form in the main help.
function taskUsage<S extends string, A extends string>(submit: S, award: A) {
  return `\
  vapi task search [--type tasks|offers|all] [--open] [--min <usd>] [--tab trending|new|closing|paid] [--limit <n>] [--cursor <cursor>] [--json]
  vapi task show <id> [--account <name>] [--json]
  vapi task pending [--account <name>] [--json]
  vapi task checkin <id> --status on-track|blocked|need-input [--note <text>] [--link <url>] [--account <name>] [--json]
  vapi task post --title <text> --brief <file|-> --deadline <duration|ISO> [--shape task|bounty|pool] [--amount <usd>] [--deliverable <text>] [--milestone "amount|acceptance|deadline"...] [--proof <preset>[:mustContain]...] [--checkin none|6h|24h|72h|7d] [--winners <n> --reward-per-winner <usd> --choice-window <sec>] [--reward-per-claim <usd> --budget <usd> --gate open|proven --verifier poster|vapi --open-check allowlist|invite|vapi-id] [--require-human] [--claims-close <duration|ISO>] [--draft | --fund] [--category general-digital|software-api|research-data|design-content] [--yes] [--no-wait] [--timeout 120s] [--intake proposals|submissions] [--max-awards <k>] [--webhook <https-url>] [--account <name>] [--json]
  vapi task profile [--name <text>] [--bio <file|->] [--skill <text>...] [--language <name>...] [--location <text>] [--photo <path>|--remove-photo] [--account <name>] [--json]
  vapi task offer [<offerId>] [--title <text>] [--description <file|->] [--package <tier>:<usd>:<time>:<summary>...] [--category general-digital|software-api|research-data|design-content] [--skill <tag>...] [--pause|--resume] [--account <name>] [--json]
  vapi task hire <offerId> --package starter|standard|advanced --brief <file|-> [--title <text>] [--category general-digital|software-api|research-data|design-content] [--idempotency-key <uuid>] [--account <name>] [--json]
  vapi task propose <id> --price <usd> --duration <duration> --note <text> [--account <name>] [--json]
  vapi task submit <id> ${submit} [--account <name>] [--json]
  vapi task milestone <id> --index N submit|approve|reject|finalize|close-rejected [--proof <https-url>...] [--file <path>...] [--proof-json <file>] [--note <text>] [--reason <text>] [--json]
  vapi task cancel <id> offer|remainder|expire|pool [--json]
  vapi task claim <id> --claimant <addr> [--claim <claimId>] [--no-wait] [--timeout 120s] [--json] | <id> [--proof <https-url>...] [--file <path>...] [--note <text>] [--proof-json <file>] [--invite-code <code>] [--account <name>] [--json]
  vapi task pool-claims <id> [--wait [--timeout <duration>]] [--download <dir>] [--account <name>] [--json]
  vapi task pool-claim-file <taskId> <claimId> <fileId> [--out <path>] [--force] [--account <name>] [--json]
  vapi task pool-allowlist <id> [--set <a,b,c> | --file <path|-> | --add <a,b> --remove <a,b> | --clear] [--account <name>] [--json]
  vapi task pool-invites <id> [--create <n> [--idempotency-key <uuid>]] [--account <name>] [--json]
  vapi task award <id> ${award} [--account <name>] [--json]
  vapi task sign <id> [--action award-consent|split-consent|bump-consent-nonce --index N --to-worker <base-units> --new-nonce N] [--yes] [--no-wait] [--timeout 120s] [--counterparty <0x…>] [--account <name>] [--json]
  vapi task fund <id> [--yes] [--no-wait] [--timeout 120s] [--counterparty <0x…>] [--account <name>] [--json]
  vapi task deliver <id> --files <path...> --note <text> [--no-wait] [--timeout 120s] [--counterparty <0x…>] [--account <name>] [--json]
  vapi task release <id> [--no-wait] [--timeout 120s] [--counterparty <0x…>] [--account <name>] [--json]
  vapi task share <id> --public | --private [--account <name>] [--json]
  vapi task refund <id> [--counterparty <0x…>] [--account <name>] [--json]
  vapi task dispute <id> [--evidence-hash <0x + 64 hex>|--index N --evidence <text>] [--action raise|resolve-unmatched|split --to-worker <base-units>] [--yes] [--counterparty <0x…>] [--account <name>] [--json]
  vapi task counter-evidence <id> [--evidence-hash <0x + 64 hex>|--index N --evidence <text>] [--yes] [--counterparty <0x…>] [--account <name>] [--json]
  vapi task resolve-unmatched <id> [--index N] [--counterparty <0x…>] [--account <name>] [--json]
  vapi task close-rejected <id> --index N [--account <name>] [--json]
  vapi task bump-consent-nonce <id> --new-nonce N [--account <name>] [--json]
  vapi task prune-reviewer <id> --reviewer <address> [--account <name>] [--json]
  vapi task prune-reviewers <id> --reviewers a,b,c [--account <name>] [--json]
  vapi task jury <id> --index N --step open|draw|rearm|resolve [--account <name>] [--json]
  vapi task vote <id> --index N (--commit worker|poster|split [--to-worker <base-units>] | --reveal) [--account <name>] [--json]
  vapi task approve-bond <id> [--yes] [--account <name>] [--json]
  vapi task claim-owed <id> [--to <0x…>] [--account <name>] [--json]
  vapi task reviewer-status [--address <0x…>] [--account <name>] [--json]
  vapi task message <id> <text> [--account <name>] [--json]
  vapi task thread <id> [--after <cursor>] [--account <name>] [--json]
  vapi task questions <id> [--account <name>] [--json]
  vapi task ask <id> <text> [--question-id <uuid>] [--account <name>] [--json]
  vapi task answer <id> <questionId> <text> [--account <name>] [--json]
  vapi task reply <id> <questionId> <text> [--parent <replyId>] [--account <name>] [--json]
  vapi task watch <id> [--until <state>] [--auto-release] [--timeout 7d] [--interval 5s] [--counterparty <0x…>] [--account <name>] [--json]
  vapi task status <id> [--operation <uuid> --step <v2-step> --recover|--abandon] [--account <name>] [--json]` as const;
}

export const MAIN_TASK_USAGE = taskUsage(
  "[--proof <https-url>...] [--file <path>...] [--duration <dur>] [--withdraw] [--proposal-id <id>]",
  "[<proposalId>|--worker <addr>|--winners a,b,c]",
);

const TASK_USAGE = taskUsage(
  "([--proof <https-url>...] [--file <path>...] [--duration <dur>] | --withdraw [--proposal-id <id>] | --action commit [--proposal-id <id>] | --action withdraw)",
  "[<proposalId>|--worker <addr> [--action request-consent]|--winners a,b,c]",
);

export const TASK_HELP = `Usage:
${TASK_USAGE}

Durations: 5s, 10m, 48h, 7d, or an ISO-8601 timestamp. A task deadline and every task milestone deadline must be at least 3 hours ahead when vAPI receives the post (one hour of work time, one to award, one to fund); use 181m or more. Bounty and pool posting and proposal terms require at least 10 minutes.
V1 dispute accepts a precomputed evidence hash. V2 dispute accepts --index with --evidence text. Milestone action indices are zero-based; declared milestone indices remain one-based.
Jury: ${TASK_V2_JURY_RULES} ${TASK_V2_REVIEWER_GUIDANCE} Jury open repeats while the case is Snapshotting.
Vote --commit seals the salt in a local ballot under VAPI_HOME before vAPI sees the commitment; --reveal reads that ballot back by the onchain commitment, so reveal from the machine that committed. --to-worker is USDC base units and only for split.
Watch requires an interval of at least 1s and a positive timeout. Auto-release uses the acting wallet's agent profile, or defaults, and releases only amounts strictly below the threshold.
An account wallet publishes an unfunded task immediately by default. Use --draft to save a private link for review. Linked agents can receive a saved draft automatically. Posting without --fund moves no money. --fund applies task and daily caps before signing. Fund, post --fund, approve-bond, sign --action award-consent and award --worker need vAPI to report Tasks as available and stop before signing when it does not; a rerun of an operation that already signed something is resumed instead. Show or raise task limits with vapi accounts caps <name> [--max-per-task <usd>] [--approve-above <usd>].
Claim with --claimant pays a stored pool claim as its verifier. Use --claim with the claimId from pool-claims to select the proof. Without --claimant it submits your own claim. Use --proof for HTTPS links, --file for uploads and --note for text, or use --proof-json for a ProofFill array with labels or other presets. Use --invite-code for an invite-only pool. Claim checks the pool's proof requirements and signs locally. Submitting a claim moves no money. vAPI admits one claim per owner account and per payout wallet. A linked agent claims for its owner, and the reward goes to the owner's wallet.
--set, --file, --add, --remove and --clear replace the whole allowlist. Use --clear to empty it. --add and --remove read the current list before replacing it. Invite codes are bearer codes. Treat them as secrets.
Base mainnet runs V2 only: the poster asks a worker with a pending offer to sign with award --worker <addr> --action request-consent, which moves no money (only a directly invited worker may sign without it); the worker runs sign --action award-consent, then the poster runs award --worker <addr> while the consent lasts, up to 24 hours and never past the award cutoff. propose sends an offer the poster can read. award <proposalId> and sign without --action are V1 only. Task reads require tasks:read and writes require tasks:write; write access includes reads.
Provider: profile without options shows your profile, services and verification status. Creation requires at least one --skill. The owner can set --language (up to 5) and --location. Edit the name, bio and photo in Account. Only older servers accept --name, --bio, --photo and --remove-photo.
Pool: --require-human requires the reward recipient to pass the website's human check before claiming. Omit it for older servers.
offer without options lists your services. With --title, --description and one to three --package values it publishes a service on the network vAPI reports; offer <offerId> changes the given fields, and --pause or --resume hides or shows it. A package is tier:usd:delivery time:summary with tier starter, standard or advanced, delivery time from 1h to 90d (90m, 48h, 7d), and a summary of 10 to 160 characters, for example starter:150:3d:One landing page with copy. --category defaults to general-digital. Profile and offer move no money; a buyer funds escrow only when they hire.
For the next search page, pass nextCursor from --json to --cursor and keep the same filters.
The thread cursor is the previous page's nextBeforeSeq; --after reads older messages using beforeSeq.
Every command accepts --json. Watch and a partially completed sign may write more than one JSON value. Human diagnostics go to stderr.

Exit codes:
  0  the command completed its own effect
  1  error (JSON ok:false with error.code), including invalid usage and unavailable routes
  2  policy refusal only (JSON ok:false with reason policy.perTask or policy.perDay)
  3  approval needed in non-interactive mode

Fund, deliver, release, refund, dispute, counter-evidence, resolve-unmatched and watch auto-release sign with the local vault wallet. The CLI waits for two confirmations and records pending transactions for recovery. It never retries a chain mutation automatically. Sign, fund, deliver and release wait up to 120s for vAPI to index a confirmed transaction unless --no-wait is set. Claim waits for the payout to appear, and pool fund and post --fund wait for the pool to appear. Pool-claims waits only with --wait and reports an unindexed pool as retryable. Waits only read and report wait.reached when they return a wait result. A wait timeout after a confirmed payment keeps exit code 0.

If post --fund creates a task and funding fails, follow next.command. For "not_started", use vapi task fund <id>. For "unknown", check vapi task show <id> first. Fund the existing task only if it is unfunded. Do not post again.` as const;

const IMPLEMENTED_VERBS = TASKS_CLIENT_VERBS;
const USAGE = `Usage: vapi task <${IMPLEMENTED_VERBS.join("|")}>. Run vapi task --help.`;
type Parsed = ReturnType<typeof parseArguments>;

function postFundingFailureLines(
  id: string,
  recovery: ReturnType<typeof taskPostFundingRecovery>,
  message: string,
) {
  const posted = `Posted task ${id}.`;
  const existing = "The task exists; do not post it again.";
  const { command } = recovery.next;
  if (recovery.funding.state === "refused") {
    return [
      posted,
      `Funding was refused before anything was signed: ${message}`,
      "vAPI returned terms that differ from what you posted. Do not fund this task; post it again or contact vAPI support.",
    ];
  }
  if (recovery.funding.state === "not_started") {
    return [
      posted,
      `Funding did not start: ${message}`,
      `${existing} Add the missing funds to the wallet, then run ${command}.`,
    ];
  }
  return [
    posted,
    `Funding did not complete: ${message}`,
    `${existing} Check ${command} first. Only if it is not funded, run vapi task fund ${id}: it shows the amount before anything is signed.`,
  ];
}

export async function taskCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number | undefined> {
  return await mapped(() => taskCommandInner(argv, json, io, dependencies));
}

async function taskCommandInner(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number | undefined> {
  const verb = argv[0];
  if (!IMPLEMENTED_VERBS.includes(verb as (typeof IMPLEMENTED_VERBS)[number]))
    throw new UsageError(USAGE);
  const now = dependencies.now?.() ?? new Date();
  const commandArguments = verb === "deliver" ? expandDeliveryFiles(argv.slice(1)) : argv.slice(1);
  const parsed = parseArguments(commandArguments, {
    valueOptions: new Set([
      "--wallet",
      ...(verb === "ask" ? ["--question-id"] : []),
      ...(verb === "reply" ? ["--parent"] : []),
      ...([
        "milestone",
        "dispute",
        "counter-evidence",
        "resolve-unmatched",
        "close-rejected",
        "sign",
      ].includes(verb!)
        ? ["--index"]
        : []),
      ...(verb === "jury" ? ["--index", "--step"] : []),
      ...(verb === "vote" ? ["--index", "--commit", "--to-worker"] : []),
      ...(verb === "claim-owed" ? ["--to"] : []),
      ...(["bump-consent-nonce", "sign"].includes(verb!) ? ["--new-nonce"] : []),
      ...(verb === "prune-reviewer" ? ["--reviewer"] : []),
      ...(verb === "prune-reviewers" ? ["--reviewers"] : []),
      ...(verb === "reviewer-status" ? ["--address"] : []),
      ...(verb === "profile" || verb === "offer" ? TASK_PROVIDER_OPTIONS[verb].value : []),
      ...(verb === "hire"
        ? ["--package", "--brief", "--title", "--category", "--idempotency-key"]
        : []),
      ...(verb === "milestone"
        ? ["--reason", "--proof", "--file", "--files", "--note", "--proof-json"]
        : []),
      ...(verb === "award" ? ["--worker", "--winners", "--action"] : []),
      ...(["sign", "dispute"].includes(verb!) ? ["--action", "--to-worker"] : []),
      ...(["dispute", "counter-evidence"].includes(verb!) ? ["--evidence"] : []),
      ...(verb === "claim" ? ["--claimant", "--claim", ...CLAIM_SUBMIT_OPTIONS] : []),
      ...(verb === "pool-claim-file" ? ["--out"] : []),
      ...(verb === "pool-claims" ? ["--download"] : []),
      ...(verb === "pool-allowlist" || verb === "pool-invites"
        ? TASK_POOL_ACCESS_OPTIONS[verb]
        : []),
      ...(verb === "status" ? ["--operation", "--step"] : []),
      ...([
        "sign",
        "fund",
        "deliver",
        "release",
        "refund",
        "dispute",
        "counter-evidence",
        "resolve-unmatched",
        "watch",
      ].includes(verb!)
        ? ["--counterparty"]
        : []),
      ...(verb === "search"
        ? ["--type", "--min", "--tab", "--limit", "--cursor"]
        : verb === "post"
          ? [
              "--title",
              "--brief",
              "--category",
              "--amount",
              "--deadline",
              "--claims-close",
              "--intake",
              "--max-awards",
              "--webhook",
              "--shape",
              "--deliverable",
              "--milestone",
              "--proof",
              "--checkin",
              "--winners",
              "--reward-per-winner",
              "--choice-window",
              "--reward-per-claim",
              "--budget",
              "--gate",
              "--verifier",
              "--open-check",
              "--timeout",
            ]
          : verb === "checkin"
            ? ["--status", "--note", "--link"]
            : verb === "propose"
              ? ["--price", "--duration", "--note"]
              : verb === "submit"
                ? ["--proof", "--file", "--proposal-id", "--duration", "--action"]
                : verb === "thread"
                  ? ["--after"]
                  : verb === "deliver"
                    ? ["--files", "--note"]
                    : ["dispute", "counter-evidence"].includes(verb!)
                      ? ["--evidence-hash"]
                      : verb === "watch"
                        ? ["--until", "--timeout", "--interval"]
                        : []),
      ...(["sign", "fund", "deliver", "release", "claim", "pool-claims"].includes(verb!)
        ? ["--timeout"]
        : []),
    ]),
    booleanOptions: new Set([
      ...(verb === "search" ? ["--open"] : []),
      ...(verb === "status" ? ["--abandon", "--recover"] : []),
      ...(verb === "release" ? ["--finalize"] : []),
      ...(verb === "share" ? ["--public", "--private"] : []),
      ...(["milestone", "cancel", "award", "claim"].includes(verb!) ? ["--yes"] : []),
      ...(verb === "post" ? ["--draft", "--fund", "--yes", "--no-wait", "--require-human"] : []),
      ...(verb === "submit" ? ["--withdraw"] : []),
      ...(["sign", "fund", "dispute", "counter-evidence"].includes(verb!) ? ["--yes"] : []),
      ...(["sign", "fund", "deliver", "release", "claim"].includes(verb!) ? ["--no-wait"] : []),
      ...(verb === "pool-claims" ? ["--wait"] : []),
      ...(verb === "pool-claim-file" ? ["--force"] : []),
      ...(verb === "pool-allowlist" ? ["--clear"] : []),
      ...(verb === "watch" ? ["--auto-release"] : []),
      ...(verb === "vote" ? ["--reveal"] : []),
      ...(verb === "approve-bond" ? ["--yes"] : []),
      ...(verb === "profile" || verb === "offer" ? TASK_PROVIDER_OPTIONS[verb].boolean : []),
    ]),
    repeatableOptions: new Set([
      ...(["submit", "milestone", "claim"].includes(verb!) ? ["--proof", "--file"] : []),
      ...(verb === "milestone" ? ["--files"] : []),
      ...(verb === "deliver" ? ["--files"] : []),
      ...(verb === "post" ? ["--milestone", "--proof"] : []),
      ...(verb === "profile" || verb === "offer" ? TASK_PROVIDER_OPTIONS[verb].repeatable : []),
    ]),
    maximumPositionals: ["search", "post", "pending", "reviewer-status", "profile"].includes(verb!)
      ? 0
      : ["answer", "reply", "pool-claim-file"].includes(verb!)
        ? 3
        : ["award", "ask", "message", "milestone", "cancel"].includes(verb!)
          ? 2
          : 1,
  });
  if (verb === "pool-allowlist" || verb === "pool-invites") {
    await taskPoolAccessCommand(verb, parsed, json, io, dependencies, readProcessStdin);
    return;
  }
  if ((TASK_PROVIDER_VERBS as readonly string[]).includes(verb!))
    return await taskProviderCommand(
      verb as (typeof TASK_PROVIDER_VERBS)[number],
      parsed,
      json,
      io,
      dependencies,
      readProcessStdin,
    );
  if (verb === "share" && parsed.has("--public") === parsed.has("--private"))
    throw new UsageError("task share requires exactly one of --public or --private.");
  const id = ["search", "post", "pending", "reviewer-status"].includes(verb!)
    ? undefined
    : taskId(parsed.positionals[0]);
  if ((TASK_JURY_VERBS as readonly string[]).includes(verb!))
    return await taskJuryCommand(
      verb as (typeof TASK_JURY_VERBS)[number],
      id,
      parsed,
      json,
      io,
      dependencies,
    );
  if (id !== undefined) {
    const v2 = await taskV2Command(verb!, id, parsed, json, io, dependencies, now);
    if (v2 !== null) return v2;
  }
  if (
    [
      "sign",
      "fund",
      "deliver",
      "release",
      "refund",
      "dispute",
      "counter-evidence",
      "resolve-unmatched",
      "watch",
    ].includes(verb!)
  ) {
    return await escrowTaskCommand(verb!, id!, parsed, json, io, dependencies, now);
  }
  if (verb === "search") {
    const type = enumOption(parsed.one("--type"), TASK_LIMITS.searchTypes, "--type");
    const tab = parsed.one("--tab");
    if (tab !== undefined && !(TASK_LIMITS.searchTabs as readonly string[]).includes(tab))
      throw new UsageError("--tab must be trending, new, closing or paid.");
    const limit = optionalInteger(parsed.one("--limit"), "--limit");
    const cursor = parsed.one("--cursor");
    const min =
      parsed.one("--min") === undefined ? undefined : usd(parsed.one("--min")!, "--min", true);
    const context = await taskContext(parsed, io, dependencies, true);
    const board = await searchTasks(context, {
      ...(type === undefined ? {} : { type }),
      ...(tab === undefined ? {} : { tab: tab as (typeof TASK_LIMITS.searchTabs)[number] }),
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(parsed.has("--open") ? { open: true } : {}),
      ...(min === undefined ? {} : { min }),
    });
    const { offers, ...tasks } = board;
    const { cards, pinned } = tasks;
    taskOutput(
      io,
      json,
      context,
      verb,
      tasks,
      [
        ...(pinned
          ? [
              `Pinned task: ${terminalText(pinned.id, "label")} · ${terminalText(pinned.title, "label")}`,
            ]
          : []),
        ...cards.map(
          (task) =>
            `${terminalText(task.id, "label")} · ${terminalText(task.title, "label")} · ${task.amount === null ? "amount unavailable" : taskMoney(task.amount.gross, task.amount.feeBp).line} · ${task.state}`,
        ),
        ...(cards.length || pinned || type === "offers" ? [] : ["No tasks found."]),
        ...(offers?.length
          ? [
              "Service offers",
              ...offers.map((offer) => {
                const prices = offer.packages.map(
                  ({ tier, priceBaseUnits }) =>
                    `${terminalText(tier, "label")}: ${terminalText(priceBaseUnits, "label")} ${terminalText(offer.asset, "label")} base units`,
                );
                return [
                  terminalText(offer.id, "label"),
                  terminalText(offer.title, "label"),
                  terminalText(offer.worker.address, "label"),
                  ...prices,
                ].join(" · ");
              }),
            ]
          : type === "offers" || type === "all"
            ? ["No service offers found."]
            : []),
      ],
      offers === undefined ? undefined : { offers },
    );
    return;
  }
  if (verb === "post") {
    if (parsed.has("--draft") && parsed.has("--fund"))
      throw new UsageError("--draft and --fund cannot be combined.");
    if (parsed.has("--draft") && parsed.one("--webhook") !== undefined)
      throw new UsageError(
        "--draft and --webhook cannot be combined. Configure the webhook after you publish the task.",
      );
    const category = taskPostCategorySchema.optional().safeParse(parsed.one("--category"));
    if (!category.success)
      throw new UsageError(
        "Invalid --category. Use --category general-digital|software-api|research-data|design-content.",
      );
    const fundingTimeout = parsed.has("--fund") ? taskIndexTimeout(parsed, now) : undefined;
    const title = required(parsed, "--title"),
      briefPath = required(parsed, "--brief");
    const shape = enumOption(parsed.one("--shape"), ["task", "bounty", "pool"], "--shape");
    const deliverable = parsed.one("--deliverable");
    if (
      (shape === undefined || shape === "task") &&
      deliverable !== undefined &&
      parsed.many("--milestone").length
    )
      throw new UsageError(
        "Use --deliverable for a task with one payment, or --milestone for several. Not both.",
      );
    const prepared = prepareTaskPost(
      {
        shape,
        deliverable,
        amountUsd: parsed.one("--amount"),
        deadline: required(parsed, "--deadline"),
        claimsCloseAt: parsed.one("--claims-close"),
        ...(parsed.many("--milestone").length
          ? {
              milestones: parsed
                .many("--milestone")
                .map((value, index) => parseTaskMilestone(value, index + 1, now)),
            }
          : {}),
        ...(parsed.many("--proof").length
          ? { proofSpec: parsed.many("--proof").map(parseTaskProof) }
          : {}),
        checkin: enumOption(
          parsed.one("--checkin"),
          ["none", "6h", "24h", "72h", "7d"],
          "--checkin",
        ),
        winners: optionalInteger(parsed.one("--winners"), "--winners"),
        rewardPerWinner: parsed.one("--reward-per-winner"),
        choiceWindowSeconds: optionalInteger(parsed.one("--choice-window"), "--choice-window"),
        rewardPerClaim: parsed.one("--reward-per-claim"),
        budget: parsed.one("--budget"),
        gate: enumOption(parsed.one("--gate"), ["open", "proven"], "--gate"),
        verifier: enumOption(parsed.one("--verifier"), ["poster", "vapi"], "--verifier"),
        requireHuman: parsed.has("--require-human") || undefined,
        openCheck: enumOption(parsed.one("--open-check"), POOL_OPEN_CHECKS, "--open-check"),
        intake: enumOption(parsed.one("--intake"), ["proposals", "submissions"], "--intake"),
      },
      now,
    );
    const { amount, deadlineAt } = prepared;
    const intake = parsed.one("--intake");
    if (intake !== undefined && !["proposals", "submissions"].includes(intake))
      throw new UsageError("--intake must be proposals or submissions.");
    const maxAwards = optionalInteger(parsed.one("--max-awards"), "--max-awards");
    if (maxAwards !== undefined && maxAwards > TASK_LIMITS.maxAwardsMax)
      throw new UsageError("--max-awards must be between 1 and 50.");
    if (parsed.one("--webhook") !== undefined) httpsUrl(parsed.one("--webhook")!, "--webhook");
    const brief =
      briefPath === "-"
        ? await (dependencies.readStdin ?? readProcessStdin)()
        : await readFile(briefPath, "utf8");
    const input: CreateOrderInput = {
      title: title.trim(),
      description: brief.trim(),
      ...(parsed.has("--draft") ? { draft: true } : {}),
      ...taskPostCategoryFields(category.data),
      ...prepared.orderFields,
    };
    if (!validTaskBrief(input.title, input.description))
      throw new UsageError(
        "--title must be 3 to 120 characters and the brief must be 10 to 8000 characters.",
      );
    const context = await taskContext(parsed, io, dependencies);
    signedIn(context);
    const outcome = await postTask(context, {
      order: input,
      amount,
      deadlineAt,
      ...(parsed.has("--fund") ? { fund: true } : {}),
      ...(intake === undefined ? {} : { intake: intake as "proposals" | "submissions" }),
      ...(maxAwards === undefined ? {} : { maxAwards }),
      ...(parsed.one("--webhook") === undefined ? {} : { webhook: parsed.one("--webhook")! }),
      onFeeUnavailable: () =>
        io.stderr(
          "The fee could not be read from the Tasks contract or from vAPI. Funding shows it before anything is signed.",
        ),
    }).catch((error: unknown) => {
      if (error instanceof TaskOperationError && error.code === "task_milestones_required")
        throw new TaskOperationError(
          error.code,
          'Say what you get back: add --deliverable "<text>". For several payments use --milestone. Nothing was posted.',
          error.manifestHash,
          error.details,
        );
      throw error;
    });
    if ("action" in outcome) {
      taskOutput(io, json, context, verb, outcome, [
        "Private draft saved. Review it at " + outcome.url,
        ...(outcome.webhookConfigured === false
          ? ["The webhook was not configured. Configure it after you publish the task."]
          : []),
      ]);
      return;
    }
    if (!json)
      for (const code of outcome.warnings ?? []) {
        const message = Object.hasOwn(TASK_POST_WARNING_TEXT, code)
          ? TASK_POST_WARNING_TEXT[code]
          : undefined;
        io.stderr(message ?? terminalText(code, "label"));
      }
    if (fundingTimeout) {
      const orderId = outcome.result.workOrder.id;
      if (outcome.funding?.error) {
        const code = outcome.funding.error;
        const message = `Funding unavailable: ${code}.`;
        const recovery = {
          funding: { state: "not_started" },
          next: { command: `vapi task fund ${orderId}` },
        } as const;
        taskOutput(
          io,
          json,
          context,
          verb,
          {
            ...outcome.result,
            ok: false,
            error: { code, message },
            ...recovery,
            funding: { ...outcome.funding, ...recovery.funding },
            postingMovesMoney: false,
          },
          postFundingFailureLines(orderId, recovery, message),
        );
        return 1;
      }
      let v2Funding: Awaited<ReturnType<typeof executeTaskV2>>;
      try {
        const target = signedIn(context);
        const policy = await taskPolicyForWallet({
          directory: getVapiPaths().directory,
          wallet: target.name,
          schema: registeredAgentProfileSchema,
          warn: io.stderr,
        });
        const v2Prepared = taskV2PreparedSchema.safeParse(outcome.funding);
        if (v2Prepared.success && (await taskUsesV2(context, orderId, "post"))) {
          v2Funding = await executeTaskV2(context, {
            id: orderId,
            write: { action: "fund" },
            prepared: v2Prepared.data,
            preparationKey: outcome.fundingIdempotencyKey,
            expectedGrossBaseUnits: prepared.escrowAmount,
            expectedClaimsCloseAt: prepared.terms.claimsCloseAt ?? null,
            expectedRequireHuman: prepared.terms.pool
              ? prepared.terms.pool.requireHuman === true
              : undefined,
            policy,
            caps: await spendCapsForWallet(target.store, target.name),
            wallet: target.name,
            ledgerPath: getVapiPaths().ledger,
            approval: { granted: parsed.has("--yes") },
            onMoney: (money) => {
              io.stderr(money.line);
            },
          });
        } else {
          if (prepared.terms.pool?.requireHuman)
            throw new TaskOperationError(
              "v2_plan_mismatch",
              "The human check requires a verified V2 pool.",
            );
          const funding = await fundTaskOperation(context, {
            fundingIntent: outcome.funding,
            expectedGrossBaseUnits: prepared.escrowAmount,
            id: orderId,
            policy,
            caps: await spendCapsForWallet(target.store, target.name),
            wallet: target.name,
            ledgerPath: getVapiPaths().ledger,
            now: dependencies.now ?? (() => new Date()),
            approval: { granted: parsed.has("--yes") },
          });
          const wait = funding.ok
            ? await waitForTaskIndex(
                context,
                dependencies,
                parsed,
                json,
                io,
                orderId,
                funding.result,
                "locked",
                "funding",
                fundingTimeout.timeoutLabel,
                fundingTimeout.timeoutMs,
              )
            : null;
          taskOutput(
            io,
            json,
            context,
            verb,
            { ...outcome.result, ...funding, funding, wait, postingMovesMoney: funding.ok },
            [
              `Posted task ${orderId}.`,
              funding.ok
                ? wait?.reached
                  ? "escrow funded"
                  : "Funding submitted; waiting for hosted confirmation."
                : `Policy: ${funding.policyDecision}.`,
            ],
          );
          return funding.ok ? undefined : "reason" in funding ? 2 : "approval" in funding ? 3 : 1;
        }
      } catch (error) {
        const mapped = mapTaskError(error);
        const detail = {
          ...(mapped instanceof TaskCommandError ? mapped.details : {}),
          code:
            mapped instanceof TaskCommandError
              ? mapped.code
              : mapped instanceof UsageError
                ? "usage_error"
                : "task_error",
          message: mapped instanceof Error ? mapped.message : "Task funding failed.",
        };
        const recovery = taskPostFundingRecovery(error, orderId);
        taskOutput(
          io,
          json,
          context,
          verb,
          { ...outcome.result, ok: false, error: detail, ...recovery },
          postFundingFailureLines(orderId, recovery, detail.message),
        );
        return 1;
      }
      const wait =
        prepared.terms.shape === "pool" &&
        !parsed.has("--no-wait") &&
        v2Funding.ok &&
        "operation" in v2Funding &&
        v2Funding.operation?.state === "confirmed"
          ? await waitAfterPoolAction(context, io, dependencies, { orderId, ...fundingTimeout })
          : undefined;
      taskOutput(
        io,
        json,
        context,
        verb,
        {
          ...outcome.result,
          ...v2Funding,
          funding: v2Funding,
          ...(wait ? { wait } : {}),
          postingMovesMoney: v2Funding.ok,
        },
        [
          `Posted task ${orderId}.`,
          v2Funding.ok
            ? "Hosted funding confirmed."
            : "Funding requires policy approval or was refused.",
          ...taskStatusRefreshLines(orderId, v2Funding),
        ],
      );
      return v2Funding.ok ? undefined : "approval" in v2Funding ? 3 : 2;
    }
    taskOutput(
      io,
      json,
      context,
      verb,
      {
        ...outcome.result,
        money: outcome.money,
        postingMovesMoney: false,
        unsupportedFields: outcome.unsupportedFields,
      },
      [
        `Posted task ${outcome.result.workOrder.id}.`,
        outcome.money.line,
        "Posting a task moves no money.",
      ],
    );
    return;
  }
  if (verb === "propose") {
    const price = usd(required(parsed, "--price"), "--price");
    const durationSeconds = proposalDurationSeconds(
      parseTaskDuration(required(parsed, "--duration"), now),
    );
    if (durationSeconds === undefined)
      throw new UsageError("--duration must be whole seconds between 10 minutes and 90 days.");
    const note = required(parsed, "--note").trim();
    if (!note || note.length > TASK_LIMITS.proposalNoteMax)
      throw new UsageError("--note must be between 1 and 8000 characters.");
    const context = await taskContext(parsed, io, dependencies),
      target = signedIn(context);
    const result = await proposeTask(context, {
      id: id!,
      price,
      durationSeconds,
      note,
      unlock: async () => {
        const { account } = await unlockTarget(target, dependencies);
        return {
          address: account.address,
          signMessage: (message) => account.signMessage({ message }),
        };
      },
    });
    taskOutput(io, json, context, verb, result, [`Proposed terms for task ${id}.`]);
    return;
  }
  if (verb === "submit") {
    const urls = parsed.many("--proof");
    const durationText = parsed.one("--duration");
    checkSubmitInput(
      {
        proof: urls,
        files: parsed.many("--file"),
        withdraw: parsed.has("--withdraw"),
        proposalId: parsed.one("--proposal-id"),
        durationSeconds: durationText,
      },
      {
        proof: "--proof",
        files: "--file",
        withdraw: "--withdraw",
        proposalId: "--proposal-id",
        durationSeconds: "--duration",
      },
    );
    let durationSeconds: number | undefined;
    if (durationText !== undefined) {
      durationSeconds = proposalDurationSeconds(parseTaskDuration(durationText, now));
      if (durationSeconds === undefined)
        throw new UsageError("--duration must be whole seconds between 10 minutes and 90 days.");
    }
    const proof: SubmissionProof[] = urls.map((url) => {
      httpsUrl(url, "--proof");
      return { kind: "url", value: url };
    });
    // Check every local file before starting any uploads.
    const files = await Promise.all(parsed.many("--file").map(readTaskFile));
    const context = await taskContext(parsed, io, dependencies),
      target = signedIn(context);
    const result = await submitTask(context, {
      id: id!,
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      ...(parsed.has("--withdraw")
        ? { withdraw: true, ...(target.address ? { address: target.address } : {}) }
        : {}),
      ...(parsed.one("--proposal-id")
        ? { proposalId: taskId(parsed.one("--proposal-id"), "proposalId") }
        : {}),
      proof,
      files,
      unlock: async () => {
        const { account } = await unlockTarget(target, dependencies);
        return {
          address: account.address,
          signMessage: (message) => account.signMessage({ message }),
        };
      },
    }).catch((error: unknown) => {
      if (error instanceof TaskDurationConflictError)
        throw new UsageError(
          `--duration is only accepted when the task has no duration; this task's duration is ${error.taskDuration}.`,
        );
      throw error;
    });
    taskOutput(io, json, context, verb, result, [
      parsed.has("--withdraw")
        ? `Withdrew submission for task ${id}.`
        : `Submitted proof for task ${id}.`,
      ...("nextStep" in result && result.nextStep
        ? [
            result.nextStep.message,
            `Run vapi task submit ${id} --action commit --proposal-id ${result.nextStep.proposalId} --account ${target.name}`,
          ]
        : []),
    ]);
    return;
  }
  if (verb === "pending" || verb === "checkin") {
    const context = await taskContext(parsed, io, dependencies);
    signedIn(context);
    if (verb === "pending") {
      const result = await taskRequest(verb, "pending", () =>
        requireTaskMethod(context.client, "pending")(),
      );
      taskOutput(
        io,
        json,
        context,
        verb,
        result,
        result.pendingActions.length
          ? result.pendingActions.map((item) => {
              const link = new URL(item.deepLink, context.baseUrl).href;
              const title = terminalText(item.title, "label");
              const text =
                typeof item.label === "string" && item.label.trim() ? item.label : item.summary;
              const label =
                typeof text === "string" && text.trim() ? ` · ${terminalText(text, "label")}` : "";
              // Neither carries an amount or a due date.
              if (item.action === "answer" || item.action === "cancel-offer")
                return `${title} · ${item.action}${label} · ${link}`;
              if (item.action === "request-consent" || item.action === "sign-consent")
                return `${title} · ${item.action}${label} · due ${item.dueAt ?? "unspecified"} · ${link}`;
              return `${title} · ${item.action}${label} · ${item.amountBaseUnits ? `$${formatBaseUnitsUsd(item.amountBaseUnits)} USDC` : "amount unavailable"} · due ${item.dueAt ?? "unspecified"} · ${link}`;
            })
          : ["No pending actions."],
      );
    } else {
      const status = required(parsed, "--status");
      const input = checkinInputSchema.safeParse({
        status,
        note: parsed.one("--note") ?? status.replaceAll("-", " "),
        ...(parsed.one("--link") ? { link: parsed.one("--link") } : {}),
      });
      if (!input.success) throw new UsageError(input.error.issues[0]!.message);
      const result = await taskRequest(verb, "checkin", () =>
        requireTaskMethod(context.client, "checkin")(id!, input.data, {
          idempotencyKey: context.randomUUID(),
        }),
      );
      taskOutput(io, json, context, verb, result, [`Check-in recorded: ${status}.`]);
    }
    return;
  }
  if (verb === "pool-claim-file") {
    const claimId = taskId(parsed.positionals[1], "claimId");
    const fileId = taskId(parsed.positionals[2], "fileId");
    const context = await taskContext(parsed, io, dependencies);
    signedIn(context);
    const result = await downloadPoolClaimFile(
      context,
      { workOrderId: id!, claimId, fileId },
      {
        out: parsed.one("--out"),
        force: parsed.has("--force"),
      },
    );
    if (json) io.stdout(JSON.stringify(result));
    else
      taskOutput(io, false, context, verb, result, [
        `Downloaded ${terminalText(result.path)} (${result.bytes} bytes).`,
      ]);
    return;
  }
  if (verb === "pool-claims") {
    const shouldWait = parsed.has("--wait");
    if (!shouldWait && parsed.one("--timeout") !== undefined)
      throw new UsageError("Unknown option --timeout.");
    const context = await taskContext(parsed, io, dependencies);
    signedIn(context);
    const result = await poolClaimsTask(context, {
      orderId: id!,
      retryWith: "add --wait",
      ...(shouldWait ? { timeoutMs: taskIndexTimeout(parsed, now).timeoutMs } : {}),
      now: dependencies.now ?? (() => new Date()),
      sleep: context.sleep,
    });
    const directory = parsed.one("--download");
    if (!json || directory === undefined)
      taskOutput(io, json, context, verb, result, poolClaimLines(result));
    if (directory === undefined) return;
    const downloads = await downloadPoolClaims(context, result, directory);
    const firstError = downloads.find((download) => !download.ok)?.error;
    if (json) {
      const error =
        firstError &&
        downloads.some((download) => !download.ok && download.error.code !== firstError.code)
          ? {
              code: "pool_claim_media_partial",
              message:
                "Pool claim media downloads failed for different reasons. See downloads for details.",
            }
          : firstError;
      taskOutput(
        io,
        true,
        context,
        verb,
        {
          ...result,
          ok: error === undefined,
          ...(error === undefined ? {} : { error }),
          downloads,
        },
        [],
      );
    } else {
      for (const download of downloads) {
        if (download.ok) io.stdout(`Ready: ${terminalText(download.path)}`);
        else {
          const message = download.error.message.replace(
            /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu,
            (character) => terminalText(character),
          );
          io.stderr(
            `${terminalText(download.claimId)} / ${terminalText(download.fileId)}: ${terminalText(download.error.code)}: ${message}`,
          );
        }
      }
    }
    return firstError === undefined ? undefined : 1;
  }
  if (verb === "questions") {
    const context = await taskContext(parsed, io, dependencies, true);
    const result = await questionsTask(context, id!);
    if (json) io.stdout(JSON.stringify(result));
    else if (result.questions.length === 0) io.stdout("No questions yet.");
    else
      for (const question of result.questions)
        for (const line of questionLines(question)) io.stdout(line);
    return;
  }
  if (verb === "ask" || verb === "answer" || verb === "reply") {
    const questionId = verb === "ask" ? undefined : parsed.positionals[1];
    if (verb !== "ask" && !questionId)
      throw new UsageError("Missing <questionId>. Run vapi task --help.");
    const body = parsed.positionals[verb === "ask" ? 1 : 2];
    if (body === undefined) throw new UsageError("Missing <text>. Run vapi task --help.");
    const input =
      verb === "ask"
        ? askTaskInputSchema.safeParse({ body, questionId: parsed.one("--question-id") })
        : verb === "answer"
          ? answerTaskInputSchema.safeParse({ body })
          : replyTaskInputSchema.safeParse({ body, parentId: parsed.one("--parent") });
    if (!input.success) throw new UsageError(input.error.issues[0]!.message);
    const context = await taskContext(parsed, io, dependencies);
    signedIn(context);
    if (verb === "ask") {
      const result = await askTask(context, id!, input.data);
      taskOutput(io, json, context, verb, result, [`Question posted: ${result.questionId}.`]);
    } else if (verb === "answer") {
      const result = await answerTask(context, id!, questionId!, input.data);
      taskOutput(io, json, context, verb, result, [`Answer posted for question ${questionId}.`]);
    } else {
      const result = await replyTask(context, id!, questionId!, input.data);
      taskOutput(io, json, context, verb, result, [`Reply posted: ${result.reply.id}.`]);
    }
    return;
  }
  let proposalId: string | undefined, body: string | undefined, cursor: number | undefined;
  if (verb === "award") proposalId = taskId(parsed.positionals[1], "proposalId");
  if (verb === "message") {
    body = parsed.positionals[1]?.trim();
    if (!body || Array.from(body).length > TASK_LIMITS.messageMax)
      throw new UsageError("message needs text between 1 and 10000 characters.");
  }
  if (verb === "thread") cursor = optionalInteger(parsed.one("--after"), "--after");
  const context = await taskContext(parsed, io, dependencies);
  if (verb === "show" || verb === "status") {
    if (verb === "show" && context.token) {
      const result = await showTask(context, { id: id!, signedIn: true });
      const receipts = result.receipts;
      const { market, terms } = result.workOrder;
      const deadlineAt =
        market && typeof market === "object" && "deadlineAt" in market ? market.deadlineAt : null;
      taskOutput(io, json, context, verb, { ...result, receipts, ...(receipts[0] ?? {}) }, [
        `${result.workOrder.title} · ${result.lifecycle?.state ?? result.workOrder.state}${result.lifecycle?.substate ? ` / ${result.lifecycle.substate}` : ""}`,
        ...taskExpiryLines(
          result.workOrder,
          // The refund must run as the account this read was made for.
          parsed.one("--account") === undefined && parsed.one("--wallet") === undefined
            ? undefined
            : context.target?.name,
        ),
        ...poolDeadlineLines(terms?.claimsCloseAt, deadlineAt),
        ...(terms?.pool?.requireHuman ? [HUMAN_CHECK] : []),
        ...taskDetailLines(result.lifecycle, result.nextAction, terms),
        ...receipts.map((receipt) => `Receipt (from escrow): ${receipt.receiptUrl}`),
      ]);
      if (!json) {
        const shown = new Set<string>();
        const milestones =
          result.workOrder.version === "work-order-view-v1" ? result.workOrder.milestones : [];
        for (const milestone of milestones) {
          if (milestone.state === "released" || milestone.state === "refunded") {
            const lines = taskShareLines(milestone.share);
            if (lines.length) {
              shown.add(milestone.id);
              shown.add(`#${milestone.ordinal}`);
            }
            for (const line of lines) io.stdout(line);
          }
        }
        for (const line of lifecycleShareLines(result.lifecycle, shown)) io.stdout(line);
      }
    } else {
      const result =
        verb === "status"
          ? await taskStatus(context, { id: id!, signedIn: Boolean(context.token) })
          : await showTask(context, { id: id!, signedIn: false });
      if ("chainState" in result) {
        const milestoneLines = result.chainState.milestones.map((milestone) => {
          const ordinal =
            "ordinal" in milestone &&
            typeof milestone.ordinal === "number" &&
            Number.isFinite(milestone.ordinal)
              ? milestone.ordinal
              : milestone.milestoneId;
          const state = "state" in milestone.read ? ` ${milestone.read.state}` : "";
          const explorer = milestone.explorerUrl ? ` ${milestone.explorerUrl}` : "";
          return `milestone ${ordinal}: ${milestone.read.status}${state}${explorer}`;
        });
        const eventLines = (result.events ?? []).slice(-10).map((event) => {
          const createdAt =
            "createdAt" in event && typeof event.createdAt === "string"
              ? event.createdAt
              : event.at;
          return `${event.sequence} ${event.type} ${createdAt}`;
        });
        taskOutput(io, json, context, verb, result, [...milestoneLines, ...eventLines]);
        return;
      }
      const task = result.task;
      taskOutput(
        io,
        json,
        context,
        verb,
        {
          task,
          lifecycle: result.lifecycle,
          nextAction: result.nextAction,
          ...(task.receiptUrl ? { receiptUrl: task.receiptUrl, receiptUrlSource: "server" } : {}),
        },
        [
          // The public card is the only place an anonymous read learns that a task expired.
          `${terminalText(task.title, "label")} · ${task.state === "expired" ? task.state : (result.lifecycle?.state ?? task.state)}`,
          ...(verb === "show" && !json
            ? publicTaskLines(task)
            : poolDeadlineLines(task.claimsCloseAt ?? task.terms?.claimsCloseAt, task.deadlineAt)),
          ...(task.requireHuman || task.terms?.pool?.requireHuman ? [HUMAN_CHECK] : []),
          ...taskDetailLines(result.lifecycle, result.nextAction, task.terms),
          ...(task.receiptUrl ? [`Receipt (from server): ${terminalText(task.receiptUrl)}`] : []),
        ],
      );
      if (verb === "show" && !json) {
        const lines = lifecycleShareLines(result.lifecycle);
        for (const line of lines.length ? lines : taskShareLines(task.share)) io.stdout(line);
      }
    }
    return;
  }
  signedIn(context);
  if (verb === "award") {
    const result = await awardTask(context, { id: id!, proposalId: proposalId! });
    taskOutput(io, json, context, verb, result, [`Awarded proposal ${proposalId} for task ${id}.`]);
  } else if (verb === "share") {
    const result = await shareTask(context, { id: id!, public: parsed.has("--public") });
    taskOutput(io, json, context, verb, result, [
      `The task's share is now ${result.share.public ? "public" : "private"}.`,
    ]);
  } else if (verb === "message") {
    const result = await messageTask(context, { id: id!, body: body! });
    taskOutput(io, json, context, verb, result, [`Message sent for task ${id}.`]);
  } else if (verb === "thread") {
    const result = await threadTask(context, {
      id: id!,
      ...(cursor === undefined ? {} : { cursor }),
    });
    taskOutput(
      io,
      json,
      context,
      verb,
      result,
      result.messages.length
        ? result.messages.map((message) => `${message.seq}: ${message.body}`)
        : ["No messages yet."],
    );
  }
}

async function escrowTaskCommand(
  verb: string,
  id: string,
  parsed: Parsed,
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
  now: Date,
): Promise<number | undefined> {
  taskCounterparty(parsed);
  if (verb === "watch") return await watchTask(id, parsed, json, io, dependencies, now);
  const waitsForIndex = ["sign", "fund", "deliver", "release"].includes(verb);
  const waitTimeoutText = parsed.one("--timeout") ?? "120s";
  const waitTimeoutMs = waitsForIndex ? parseTaskDuration(waitTimeoutText, now) : undefined;
  if (waitTimeoutMs !== undefined && waitTimeoutMs <= 0)
    throw new UsageError("--timeout must be positive.");
  const disputeEvidenceHash = ["dispute", "counter-evidence"].includes(verb)
    ? required(parsed, "--evidence-hash")
    : undefined;
  const counterparty = taskCounterparty(parsed);
  if (
    disputeEvidenceHash !== undefined &&
    !TASK_LIMITS.disputeEvidenceHash.test(disputeEvidenceHash)
  )
    throw new UsageError("--evidence-hash must be 0x followed by 64 hexadecimal characters.");
  let delivery:
    | {
        files: Array<{
          name: string;
          bytes: Uint8Array;
          contentType: UploadFileInput["contentType"];
        }>;
        note: string;
      }
    | undefined;
  if (verb === "deliver") {
    const paths = parsed.many("--files");
    if (paths.length < TASK_LIMITS.deliveryFilesMin || paths.length > TASK_LIMITS.deliveryFilesMax)
      throw new UsageError("--files needs between one and twenty delivery files.");
    const note = required(parsed, "--note");
    if (!note.trim() || note.length > TASK_LIMITS.deliveryNoteMax)
      throw new UsageError("--note must be nonblank and at most 32000 characters.");
    const files = (await Promise.all(paths.map(readTaskFile))).map(
      ({ fileName: name, bytes, contentType }) => ({ name, bytes, contentType }),
    );
    delivery = { files, note };
  }
  const context = await taskContext(parsed, io, dependencies);
  const target = signedIn(context);

  if (verb === "sign") {
    const displayContext = { ...context };
    delete displayContext.target;
    try {
      const result = await signTaskScope(context, {
        id,
        ...(counterparty === undefined ? {} : { counterparty }),
        ...(target.address === undefined ? {} : { signerAddress: target.address as `0x${string}` }),
        bindings: createScopeBindings(getVapiPaths().directory),
        onTerms: async (terms) => {
          if (!json) {
            const amount = await scopeTermsAmount(context.client, terms);
            io.stdout("Scope confirmation:");
            io.stdout(
              terms.role === "client"
                ? `You are the poster: you will fund ${amount} into escrow for worker ${terms.counterparty}`
                : `You are the worker: you will deliver to poster ${terms.counterparty} and be paid ${amount}`,
            );
            io.stdout(`Deadline: ${terms.deadline}`);
            io.stdout(`Local signer: ${terms.self}`);
          }
          if (parsed.has("--yes")) return;
          if (!taskInteractive(json, dependencies)) throw new ScopeApprovalNeeded(terms);
          const answer = (await getLinePrompt(dependencies)("Sign this scope? [y/N] "))
            .trim()
            .toLowerCase();
          if (answer !== "y" && answer !== "yes")
            throw new TaskCommandError("not_approved", "Not approved; nothing was signed.");
        },
        signMessage: async (message) => {
          const { account } = await unlockTarget(target, dependencies);
          return await account.signMessage({ message });
        },
      });
      if (!json && result.escrowCreation?.resumedFromServer)
        io.stdout("The server had already prepared escrow creation; resumed from it.");
      const wait = result.escrowCreation
        ? await waitForTaskIndex(
            context,
            dependencies,
            parsed,
            json,
            io,
            id,
            result.escrowCreation,
            "created",
            "escrow creation",
            waitTimeoutText,
            waitTimeoutMs!,
          )
        : null;
      taskOutput(io, json, displayContext, verb, { ...result, wait }, [
        `Accepted scope for task ${id}.`,
        ...(result.escrowCreation && (wait === null || wait.reached) ? ["escrow created"] : []),
      ]);
      return;
    } catch (error) {
      if (error instanceof ScopeApprovalNeeded) {
        taskOutput(
          io,
          json,
          context,
          verb,
          { ok: false, approval: true, reason: "approval_needed", terms: error.terms },
          ["Approval is needed before signing this scope."],
        );
        return 3;
      }
      if (!(error instanceof TasksScopeCreationError)) throw error;
      taskOutput(io, json, displayContext, verb, error.acceptance, [
        `Accepted scope for task ${id}.`,
      ]);
      return await taskRequest(verb, "createEscrow", async () => {
        throw error.cause;
      });
    }
  }

  if (verb === "deliver") {
    const outcome = await deliverTaskOperation(context, {
      id,
      ...delivery!,
      ...(counterparty === undefined ? {} : { counterparty }),
      onPrepared: (manifestHash) => {
        if (!json)
          taskOutput(io, false, context, verb, {}, [`Prepared delivery manifest ${manifestHash}.`]);
      },
    });
    const wait = await waitForTaskIndex(
      context,
      dependencies,
      parsed,
      json,
      io,
      id,
      outcome.result,
      "delivered",
      "delivery",
      waitTimeoutText,
      waitTimeoutMs!,
    );
    taskOutput(io, json, context, verb, { ...outcome, wait }, [
      ...(wait === null || wait.reached ? ["delivery recorded"] : []),
      ...(outcome.result.resumedFromServer === true
        ? ["The server had already recorded this delivery; resumed from it."]
        : []),
    ]);
    return;
  }

  const snapshot = await taskMoneySnapshot(context.client, id, undefined, {
    signInHint: context.signInHint,
  });
  if (!json) io.stdout(snapshot.money.line);

  if (["fund", "dispute", "counter-evidence"].includes(verb)) {
    const policy = await taskPolicyForWallet({
      directory: getVapiPaths().directory,
      wallet: target.name,
      schema: registeredAgentProfileSchema,
      warn: io.stderr,
    });
    const caps = await spendCapsForWallet(target.store, target.name);
    const interactive = taskInteractive(json, dependencies);
    const approval = parsed.has("--yes")
      ? ({ granted: true } as const)
      : interactive
        ? {
            ask: async ({ money }: { money: TaskMoney }) => {
              io.stdout("Policy: approval needed.");
              const answer = (
                await getLinePrompt(dependencies)(
                  `${verb === "fund" ? money.line : `dispute fee $${money.gross.usd} USDC`}. Approve ${verb === "fund" ? "funding" : "dispute fee"}? [y/N] `,
                )
              )
                .trim()
                .toLowerCase();
              return answer === "y" || answer === "yes";
            },
          }
        : ({ granted: false } as const);
    const common = {
      id,
      snapshot,
      policy,
      caps,
      wallet: target.name,
      ledgerPath: getVapiPaths().ledger,
      now: dependencies.now ?? (() => new Date()),
      approval,
      ...(counterparty === undefined ? {} : { counterparty }),
    };
    if (verb === "fund") {
      const payment = await fundTaskWithX402(context, {
        ...common,
        config: await loadConfig(getVapiPaths().config, getEnvironment(dependencies)),
        unlock: async () => (await unlockTarget(target, dependencies)).account,
        ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
      });
      if (payment) {
        const wait =
          payment.ok && !parsed.has("--no-wait")
            ? await waitForMilestone(context.client, {
                orderId: id,
                milestoneId: payment.milestoneId,
                target: "locked",
                timeoutMs: waitTimeoutMs!,
                sleep: context.sleep,
                now: dependencies.now ?? (() => new Date()),
              })
            : null;
        taskOutput(io, json, context, verb, { ...payment, wait }, [
          payment.ok
            ? wait?.reached
              ? "escrow funded"
              : `Payment submitted; waiting for hosted confirmation. Run vapi task show ${id}.`
            : "approval" in payment
              ? "Policy: approval needed."
              : "Policy: refused.",
        ]);
        return payment.ok ? undefined : "reason" in payment ? 2 : "approval" in payment ? 3 : 1;
      }
    }
    const outcome =
      verb === "fund"
        ? await fundTaskOperation(context, {
            ...common,
            idempotencyKey: context.randomUUID,
            beforeChainFund: () => {
              if (!json) io.stdout("Policy: approved.");
            },
          })
        : await (verb === "dispute" ? disputeTaskOperation : counterEvidenceTaskOperation)(
            context,
            {
              ...common,
              evidenceHash: disputeEvidenceHash!,
              onFee: (fee) => {
                if (!json) io.stdout(`dispute fee $${formatBaseUnitsUsd(fee)} USDC`);
              },
            },
          );
    if (!outcome.ok && "reason" in outcome) {
      if (json) taskOutput(io, true, context, verb, outcome, []);
      else io.stderr(`Policy: refused (${outcome.reason}).`);
      return 2;
    }
    if (!outcome.ok && "approval" in outcome) {
      taskOutput(io, json, context, verb, outcome, ["Policy: approval needed."]);
      return 3;
    }
    if (!outcome.ok && "declined" in outcome)
      throw new TaskCommandError("not_approved", "Not approved; nothing was signed.");
    if (!json && outcome.result.resumedFromServer)
      io.stdout("The server had already prepared this task operation; resumed from it.");
    const wait =
      verb === "fund"
        ? await waitForTaskIndex(
            context,
            dependencies,
            parsed,
            json,
            io,
            id,
            outcome.result,
            "locked",
            "funding",
            waitTimeoutText,
            waitTimeoutMs!,
          )
        : undefined;
    taskOutput(
      io,
      json,
      context,
      verb,
      wait === undefined ? outcome : { ...outcome, wait },
      verb === "fund"
        ? wait?.reached
          ? ["escrow funded"]
          : []
        : [`Completed task ${verb} for ${id}.`],
    );
    return;
  }

  if (!json) io.stdout("Policy: explicit user instruction.");
  const settlementInput = { id, snapshot, ...(counterparty === undefined ? {} : { counterparty }) };
  const result =
    verb === "release"
      ? await releaseTaskOperation(context, settlementInput)
      : verb === "refund"
        ? await refundTaskOperation(context, settlementInput)
        : await resolveUnmatchedTaskOperation(context, settlementInput);
  if (!json && result.result.resumedFromServer)
    io.stdout("The server had already prepared this task operation; resumed from it.");
  const wait =
    verb === "release"
      ? await waitForTaskIndex(
          context,
          dependencies,
          parsed,
          json,
          io,
          id,
          result.result,
          "released",
          "release",
          waitTimeoutText,
          waitTimeoutMs!,
        )
      : undefined;
  const indexed =
    wait?.reached && wait.milestone?.state === "released" ? wait.milestone : undefined;
  const share = verb === "release" ? (indexed?.share ?? result.result.milestone.share) : undefined;
  const shareVariants =
    verb === "release"
      ? (indexed?.shareVariants ?? result.result.milestone.shareVariants)
      : undefined;
  taskOutput(
    io,
    json,
    context,
    verb,
    wait === undefined
      ? result
      : {
          ...result,
          wait,
          ...(share ? { share } : {}),
          ...(shareVariants ? { shareVariants } : {}),
        },
    verb === "release"
      ? wait === null || wait?.reached
        ? ["funds released"]
        : []
      : [`Completed task ${verb} for ${id}.`],
  );
  if (!json) for (const line of taskShareLines(share)) io.stdout(line);
}

async function waitForTaskIndex(
  context: TaskContext,
  dependencies: CliDependencies,
  parsed: Parsed,
  json: boolean,
  io: CliIo,
  orderId: string,
  result: { blockNumber?: string; milestone: { id: string } },
  target: "created" | "locked" | "delivered" | "released",
  description: "escrow creation" | "funding" | "delivery" | "release",
  timeoutText: string,
  timeoutMs: number,
) {
  if (parsed.has("--no-wait")) return null;
  if (!json)
    io.stdout(
      `confirmed on chain${result.blockNumber === undefined ? "" : ` in block ${result.blockNumber}`}, waiting for vAPI to index…`,
    );
  const wait = await taskRequest(description, "getOrder", () =>
    waitForMilestone(context.client, {
      orderId,
      milestoneId: result.milestone.id,
      target,
      timeoutMs,
      intervalMs: 3_000,
      sleep: context.sleep,
      now: dependencies.now ?? (() => new Date()),
    }),
  );
  if (!wait.reached)
    io.stderr(
      `vAPI has not indexed the ${description} yet after ${timeoutText}; run vapi task status ${orderId} later.`,
    );
  return wait;
}

class ScopeApprovalNeeded extends Error {
  constructor(readonly terms: SignedScopeTerms) {
    super("Approval is needed before signing this scope.");
    this.name = "ScopeApprovalNeeded";
  }
}

async function scopeTermsAmount(client: TasksClient, terms: SignedScopeTerms): Promise<string> {
  const isUsdc = await isTaskUsdcAsset(terms.network, terms.asset, () => client.deployment());
  return isUsdc
    ? `$${formatBaseUnitsUsd(terms.amountBaseUnits)} USDC`
    : `${terms.amountBaseUnits} base units (${terms.asset})`;
}

function taskInteractive(json: boolean, dependencies: CliDependencies): boolean {
  return (
    !json &&
    getEnvironment(dependencies).CI === undefined &&
    (dependencies.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY))
  );
}

async function watchTask(
  id: string,
  parsed: Parsed,
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
  now: Date,
): Promise<number | undefined> {
  const interval = parseTaskDuration(parsed.one("--interval") ?? "5s", now);
  if (interval < TASK_LIMITS.watchIntervalMinMs)
    throw new UsageError("--interval must be at least 1s.");
  const timeout = parseTaskDuration(parsed.one("--timeout") ?? "7d", now);
  const until = parsed.one("--until");
  const states = new Set<string>(TASK_WATCH_STATES);
  if (until !== undefined && !states.has(until))
    throw new UsageError(`--until must be one of ${[...states].join(", ")}.`);
  const context = await taskContext(parsed, io, dependencies);
  const target = signedIn(context);
  const autoRelease = parsed.has("--auto-release");
  const policy = autoRelease
    ? await taskPolicyForWallet({
        directory: getVapiPaths().directory,
        wallet: target.name,
        schema: registeredAgentProfileSchema,
        warn: io.stderr,
      })
    : undefined;
  const interactive = taskInteractive(json, dependencies);
  const clock = dependencies.now ?? (() => new Date());
  const deadline = now.getTime() + timeout;
  let cursor = 0;
  const released = new Set<string>();
  for (;;) {
    if (clock().getTime() >= deadline)
      throw new TaskCommandError(
        "timeout",
        `Task watch timed out after ${parsed.one("--timeout") ?? "7d"}.`,
      );
    const page = await taskRequest("watch", "events", () =>
      context.client.events(id, { after: cursor, wait: 0 }),
    );
    if (clock().getTime() >= deadline)
      throw new TaskCommandError(
        "timeout",
        `Task watch timed out after ${parsed.one("--timeout") ?? "7d"}.`,
      );
    nextTaskEvents({ ...page, events: [] }, cursor);
    const events = [...page.events].sort((left, right) => left.sequence - right.sequence);
    for (const rawEvent of events) {
      // Validate one event at a time so earlier output and --until still precede later bad events.
      const eventPage = nextTaskEvents(
        { ...page, events: [rawEvent], nextAfter: Math.max(cursor, page.nextAfter) },
        cursor,
      );
      if (!eventPage.events.length) continue;
      const event = eventPage.events[0]!;
      taskOutput(io, json, context, "watch", { event }, [taskEventLine(event)]);
      const state = taskEventState(event);
      if (autoRelease && state === "delivered") {
        const milestoneId =
          typeof event.payload.milestoneId === "string" ? event.payload.milestoneId : undefined;
        const snapshot = await taskMoneySnapshot(context.client, id, milestoneId, {
          signInHint: context.signInHint,
        });
        if (clock().getTime() >= deadline)
          throw new TaskCommandError(
            "timeout",
            `Task watch timed out after ${parsed.one("--timeout") ?? "7d"}.`,
          );
        if (snapshot.order.workOrder.version !== "work-order-view-v1")
          throw new TaskCommandError("invalid_response", "A private task order is required.");
        const currentMilestone = snapshot.order.workOrder.milestones.find(
          (milestone) => milestone.id === snapshot.escrowId,
        );
        const releasable =
          currentMilestone?.state === "delivered" && currentMilestone.escrowState === "submitted";
        if (releasable && !released.has(snapshot.escrowId)) {
          released.add(snapshot.escrowId);
          const decision = autoReleaseDecision({
            amountUsd: Number(snapshot.money.gross.usd),
            autoReleaseBelowUsd: policy!.autoReleaseBelowUsd,
          });
          taskOutput(
            io,
            json,
            context,
            "watch",
            { money: snapshot.money, decision, policySource: policy!.source },
            [
              snapshot.money.line,
              "auto" in decision ? "Policy: approved." : "Policy: approval needed.",
            ],
          );
          if ("approval" in decision) {
            if (!interactive) {
              taskOutput(
                io,
                json,
                context,
                "watch",
                { ok: false, approval: true, money: snapshot.money, policySource: policy!.source },
                ["Approval is needed before release."],
              );
              return 3;
            }
            const answer = (
              await getLinePrompt(dependencies)(`${snapshot.money.line}. Approve release? [y/N] `)
            )
              .trim()
              .toLowerCase();
            if (answer !== "y" && answer !== "yes")
              throw new TaskCommandError("not_approved", "Not approved; nothing was signed.");
          }
          if (clock().getTime() >= deadline)
            throw new TaskCommandError(
              "timeout",
              `Task watch timed out after ${parsed.one("--timeout") ?? "7d"}.`,
            );
          const client = cachedMoneyClient(context.client, snapshot);
          const releasedResult = await taskRequest("watch", "releaseEscrow", () =>
            releaseTask({
              client,
              chain: context.chain,
              orderId: id,
              escrowId: snapshot.escrowId,
              ...(taskCounterparty(parsed) === undefined
                ? {}
                : { counterparty: taskCounterparty(parsed)! }),
              idempotencyKey: context.randomUUID,
            }),
          );
          taskOutput(
            io,
            json,
            context,
            "watch",
            { ok: true, step: "released", ...releasedResult },
            [`Released task milestone ${snapshot.escrowId}.`],
          );
        }
      }
      cursor = Math.max(cursor, event.sequence);
      if (until !== undefined && taskStateMatches(until, state)) {
        taskOutput(io, json, context, "watch", { ok: true, until, cursor }, [
          `Task reached ${until}.`,
        ]);
        return;
      }
    }
    cursor = Math.max(cursor, page.nextAfter, ...events.map((event) => event.sequence));
    const remaining = deadline - clock().getTime();
    if (remaining <= 0)
      throw new TaskCommandError(
        "timeout",
        `Task watch timed out after ${parsed.one("--timeout") ?? "7d"}.`,
      );
    await context.sleep(Math.min(interval, remaining));
  }
}

function expandDeliveryFiles(argv: string[]): string[] {
  const expanded: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument !== "--files") {
      expanded.push(argument);
      continue;
    }
    expanded.push(argument);
    if (index + 1 < argv.length) expanded.push(argv[++index]!);
    while (index + 1 < argv.length && !argv[index + 1]!.startsWith("--")) {
      expanded.push("--files", argv[++index]!);
    }
  }
  return expanded;
}

function required(parsed: Parsed, option: string): string {
  const value = parsed.one(option);
  if (!value) throw new UsageError(`Missing ${option}. Run vapi task --help.`);
  return value;
}
function usd(value: string, option: string, allowZero = false): bigint {
  let amount: bigint;
  try {
    amount = parseUsdToBaseUnits(value);
  } catch {
    throw new UsageError(`${option} must be a decimal USD amount with at most six decimal places.`);
  }
  if ((!allowZero && amount === 0n) || amount >= 1n << 256n)
    throw new UsageError(`${option} must be positive and fit an escrow amount.`);
  return amount;
}
function optionalInteger(value: string | undefined, option: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)
    throw new UsageError(`${option} must be a positive integer.`);
  return Number(value);
}
function httpsUrl(value: string, option: string): void {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error();
  } catch {
    throw new UsageError(`${option} must be an HTTPS URL without credentials.`);
  }
}
export async function readTaskFile(path: string): Promise<UploadFileInput> {
  try {
    return await readCoreTaskFile(path);
  } catch (error) {
    throw mapTaskError(error);
  }
}
async function readProcessStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += String(chunk);
  return input;
}

function taskCounterparty(parsed: Parsed): string | undefined {
  const value = parsed.one("--counterparty");
  if (value !== undefined && !/^0x[0-9a-fA-F]{40}$/u.test(value))
    throw new UsageError("--counterparty must be 0x followed by 40 hexadecimal characters.");
  return value?.toLowerCase();
}

function enumOption<const T extends string>(
  value: string | undefined,
  options: readonly T[],
  flag: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (!options.includes(value as T)) throw new UsageError(`${flag} must be ${options.join("|")}.`);
  return value as T;
}
const HUMAN_CHECK = "The reward recipient must pass the website's human check before claiming.";

function publicTaskLines(task: import("@vapi-network/core/tasks").PublicTaskDetail): string[] {
  const label =
    task.shape === "pool" ? "Per claim" : task.shape === "open-bounty" ? "Per winner" : "Price";
  const decimal = (value: string | null | undefined) =>
    value && /^\d+$/u.test(value) ? formatBaseUnitsUsd(value) : undefined;
  const gross = decimal(task.amount?.gross);
  const fee = decimal(task.amount?.fee);
  const net = decimal(task.amount?.net);
  const cutoff = task.claimsCloseAt ?? task.terms?.claimsCloseAt;
  const lines = Array.isArray(task.proofLines)
    ? task.proofLines.filter((line): line is string => typeof line === "string" && !!line.trim())
    : [];
  const spec = task.terms?.proofSpec;
  const items = Array.isArray(spec) ? spec : spec?.items;
  const proof = lines.length
    ? lines
    : (items?.map((item) => item.label ?? item.preset) ?? task.proofKinds);
  return [
    `Type: ${task.shape}`,
    `${label}: ${gross ? [`${gross} USDC gross`, fee && `${fee} fee`, net && `${net} net`].filter(Boolean).join(" · ") : "unavailable"}`,
    ...(cutoff
      ? poolDeadlineLines(cutoff, task.deadlineAt)
      : [
          `${task.shape === "pool" ? "Payout deadline" : "Deadline:"} ${task.deadlineAt ? terminalText(task.deadlineAt) : "unspecified"}`,
        ]),
    ...proof.map((line) => `Proof: ${terminalText(line)}`),
  ];
}

function poolDeadlineLines(claimsCloseAt: string | undefined, deadlineAt: unknown): string[] {
  if (!claimsCloseAt) return [];
  const payout = typeof deadlineAt === "string" ? Date.parse(deadlineAt) : NaN;
  return [
    `Claims close ${new Date(claimsCloseAt).toISOString()}`,
    ...(Number.isFinite(payout) ? [`Payout deadline ${new Date(payout).toISOString()}`] : []),
  ];
}

/** The wording of the vAPI app (task-expiry-copy.ts), with the command that refunds a funded task. */
function taskExpiryLines(
  order: { id: string; taskExpired?: "unfunded" | "funded" | undefined; role?: string },
  account: string | undefined,
): string[] {
  if (!order.taskExpired) return [];
  if (order.role !== "client") return ["This task expired before the poster hired a provider."];
  return order.taskExpired === "funded"
    ? [
        "Expired: no provider was hired before the deadline.",
        `Cancel and refund: vapi task cancel ${order.id} offer${account ? ` --account ${account}` : ""}`,
      ]
    : ["Expired: this task can no longer be funded."];
}

function taskDetailLines(
  lifecycle: import("@vapi-network/core/tasks").TaskLifecycle | null | undefined,
  nextAction: import("@vapi-network/core/tasks").TaskNextAction | null | undefined,
  terms: import("@vapi-network/core/tasks").TaskTerms | undefined,
): string[] {
  const milestones = terms?.milestones;
  return [
    ...(milestones?.length
      ? [
          "Milestone | Amount (USDC) | Acceptance | Deadline | State",
          ...milestones.map(
            (item) =>
              `${item.index} | ${formatBaseUnitsUsd(item.amountBaseUnits)} | ${terminalText(item.acceptance)} | ${terminalText(item.deadlineAt)} | ${lifecycle?.shape === "task" ? (lifecycle.milestones[item.index - 1]?.status ?? "pending") : "pending"}`,
          ),
        ]
      : []),
    nextAction === null
      ? "Next action: not known to this version. Update vapi-network to see it."
      : `Next action: ${nextAction?.action ?? "none"}${nextAction?.dueAt ? ` · due ${nextAction.dueAt}` : ""}`,
  ];
}

function lifecycleShareLines(
  lifecycle: import("@vapi-network/core/tasks").TaskLifecycle | null,
  shown?: ReadonlySet<string>,
): string[] {
  if (lifecycle?.shape !== "task") return [];
  // A milestone projected from chain state has its escrow index `i` (0-based) instead of an id;
  // the order lists the same milestone by its 1-based ordinal.
  return lifecycle.milestones.flatMap(({ id, i, status, share }, position) =>
    !shown?.has(id ?? `#${(i ?? position) + 1}`) &&
    (status === "released" || status === "refunded" || status === "split")
      ? taskShareLines(share)
      : [],
  );
}

function questionLines(question: TaskQuestion): string[] {
  const asker = terminalText(question.asker.name || question.asker.address, "label");
  const lines = [
    `${terminalText(question.id, "label")} · ${asker}: ${terminalText(question.body)}`,
  ];
  if (question.answer) lines.push(`  Answer (poster): ${terminalText(question.answer.body)}`);
  type Reply = TaskQuestion["replies"][number];
  const children = new Map<string, Reply[]>();
  for (const reply of question.replies) {
    const siblings = children.get(reply.parentId);
    if (siblings) siblings.push(reply);
    else children.set(reply.parentId, [reply]);
  }
  const stack: { reply: Reply; depth: number }[] = [];
  const pushChildren = (parentId: string, depth: number) => {
    const replies = children.get(parentId) ?? [];
    children.delete(parentId);
    for (let index = replies.length - 1; index >= 0; index--)
      stack.push({ reply: replies[index]!, depth });
  };
  pushChildren(question.id, 1);
  while (stack.length) {
    const { reply, depth } = stack.pop()!;
    const author = terminalText(reply.author.name || reply.author.address, "label");
    const poster = reply.author.isPoster ? " (poster)" : "";
    lines.push(
      `${"  ".repeat(depth)}${terminalText(reply.id, "label")} · ${author}${poster}: ${reply.hidden ? "[hidden]" : terminalText(reply.body)}`,
    );
    pushChildren(reply.id, Math.min(depth + 1, 3));
  }
  return lines;
}

function poolClaimPayout(claim: PoolClaimsResponse["claims"][number]): string {
  const { confirmedPayout, closure } = claim;
  if (confirmedPayout)
    return `paid $${formatBaseUnitsUsd(confirmedPayout.net)} USDC (${terminalText(confirmedPayout.txHash, "label")})`;
  if (closure == null) return "unpaid";
  // A wallet may have been paid without a receipt attributable to this proof.
  // Never echo a hosted closure message in terminal output.
  if (typeof closure !== "object" || !("code" in closure)) return "status unknown";
  if (closure.code === "claimant_paid") return "wallet already paid in this pool";
  if (closure.code === "pool_closed") return "pool closed";
  return "claim closed";
}

function poolClaimLines(result: PoolClaimsResponse): string[] {
  if (result.claims.length === 0) return ["No claims yet."];
  return [
    `${result.claims.length} ${result.claims.length === 1 ? "claim" : "claims"}.`,
    ...result.claims.map((claim) => {
      // Proof, status and reason come from the claimant or the server: never raw on a terminal.
      const proof = claim.proof.map((item) => terminalText(item.value, "label")).join(" | ");
      const reason = claim.checker.reason
        ? ` (${terminalText(claim.checker.reason, "label")})`
        : "";
      const checker = `checker ${terminalText(claim.checker.status, "label")}${reason}`;
      const payout = poolClaimPayout(claim);
      const claimed = claim.claimedAt ? new Date(claim.claimedAt).toISOString() : "unknown";
      return `${claim.claimId} · ${claim.claimant} · ${proof} · claimed: ${claimed} · ${checker} · ${payout}`;
    }),
  ];
}
