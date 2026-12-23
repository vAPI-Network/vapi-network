import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  BASE_MAINNET_CAIP2,
  DEFAULT_AUTO_RELEASE_BELOW_USD,
  DEFAULT_MAX_PER_TASK_USD,
  SWARM_NAME_PATTERN,
  accountTaskLimitsUnderProfile,
  assertWalletName,
  ceilingCapsJson,
  createRunBudget,
  createRunId,
  formatUsdc,
  getVapiPaths,
  isMissingFile,
  isRunId,
  listAgentProfiles,
  loadConfig,
  readAgentProfile,
  readSpendLedgerRows,
  readSwarm,
  readVaultFileUnlocked,
  removeAgentProfile,
  spendCapsForWallet,
  utcDateKey,
  withTaskPolicyLock,
  writeAgentProfile,
  writeJsonAtomic,
  type AgentProfile,
} from "@vapi-network/core";
import { forgetAgentLink, UNCONFIRMED_REVOCATION_MESSAGE } from "@vapi-network/core/agent-link";
import { routerUsage } from "@vapi-network/core/router-client";
import { taskPolicyForWallet } from "@vapi-network/core/tasks";
import {
  agentToolNames,
  getWallet,
  registeredAgentProfileSchema,
  runAgent,
  runLogPath,
  startDetachedRun,
} from "@vapi-network/mcp";

import { UsageError, parseArguments } from "../../args.js";
import {
  commandFetch,
  getEnvironment,
  loadCommandFetch,
  type CliDependencies,
  type CliIo,
} from "../../cli-context.js";
import {
  checkLimitRaises,
  checkTaskPolicyTransition,
  taskLimitsWithoutProfile,
} from "../../limit-raise.js";
import {
  buildAgentRunDeps,
  explicitWallet,
  positiveUsdOption,
  printAgentRefills,
  redactAgentRunResult,
  usd,
  usdOption,
  visibleLine,
} from "./agent-run.js";
import { runLoginFlow } from "../login/index.js";
import { formatCaps, formatTaskLimits, walletCreateCommand } from "../wallet/accounts.js";
import { redactDetachedRunText } from "./run-redaction.js";
import { parseRuntimeKind, resolveRuntime } from "./runtime-local.js";
import {
  getSecretStore,
  openWalletStore,
  recordAudit,
  targetWallet,
  walletHeader,
} from "../../wallet-session.js";

const AGENT_USAGE = "Usage: vapi agent create|run|list|show|pause|resume|revoke";
const CREATE_USAGE =
  "Usage: vapi agent create <name> --model <id> --instructions <file> [--call-budget <usd>] [--max-per-call <usd>] [--router-budget <usd>] [--approve-above <usd>] [--max-per-task <usd>] [--auto-release-below <usd>] [--include-unverified] [--max-steps <n>] [--yes]";
const RUN_USAGE =
  'Usage: vapi agent run <name> "<task>" [--budget <usd>] [--detach] [--runtime local] [--result-file <path>]';
const agentProfileOptions = { schema: registeredAgentProfileSchema };

export async function agentCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const subcommand = argv[0];
  switch (subcommand) {
    case "create":
      await createCommand(argv.slice(1), json, io, dependencies);
      return 0;
    case "run":
      return await runCommand(argv.slice(1), json, io, dependencies);
    case "list":
      await listCommand(argv.slice(1), json, io, dependencies);
      return 0;
    case "show":
      await showCommand(argv.slice(1), json, io, dependencies);
      return 0;
    case "pause":
      await setPausedCommand(argv.slice(1), true, json, io, dependencies);
      return 0;
    case "resume":
      await setPausedCommand(argv.slice(1), false, json, io, dependencies);
      return 0;
    case "revoke":
      await revokeCommand(argv.slice(1), json, io, dependencies);
      return 0;
    default:
      throw new UsageError(
        subcommand === undefined
          ? AGENT_USAGE
          : `Unknown agent subcommand ${JSON.stringify(subcommand)}. ${AGENT_USAGE}`,
      );
  }
}

async function createCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set([
      "--model",
      "--instructions",
      "--call-budget",
      "--max-per-call",
      "--router-budget",
      "--approve-above",
      "--max-per-task",
      "--auto-release-below",
      "--max-steps",
    ]),
    booleanOptions: new Set(["--include-unverified", "--yes"]),
    maximumPositionals: 1,
  });
  const name = assertWalletName(required(parsed.positionals[0], "<name>", CREATE_USAGE));
  const model = required(parsed.one("--model"), "--model <id>", CREATE_USAGE);
  const instructionsPath = required(
    parsed.one("--instructions"),
    "--instructions <file>",
    CREATE_USAGE,
  );
  const paths = getVapiPaths();
  if (await profileFileExists(paths.agentsDir, name)) {
    throw new Error(`Agent ${name} already exists.`);
  }

  const instructions = await readFile(instructionsPath, "utf8");
  if (instructions.length > 20_000) {
    throw new UsageError("--instructions must contain at most 20000 characters.");
  }
  const callBudget = usdOption(parsed.one("--call-budget") ?? "1", "--call-budget", true);
  const maxPerCall = usdOption(parsed.one("--max-per-call") ?? "0.05", "--max-per-call");
  if (BigInt(maxPerCall.atomic) > BigInt(callBudget.atomic)) {
    throw new UsageError("The per-call cap cannot be larger than the per-day cap.");
  }
  const routerBudget = usdOption(parsed.one("--router-budget") ?? "1", "--router-budget", true);
  // An account that already exists keeps what its owner set. A task limit set below the
  // default goes into the profile unless an option names another value.
  const initialStore = await openWalletStore(dependencies);
  const owned = initialStore.entry(name);
  const stricter = accountTaskLimitsUnderProfile(owned?.taskPolicy);
  const defaultMaxPerTask = stricter?.maxPerTaskUsd ?? DEFAULT_MAX_PER_TASK_USD;
  const approveAbove = usdOption(
    parsed.one("--approve-above") ?? String(stricter?.approveAboveUsd ?? 0.5),
    "--approve-above",
  );
  const maxSteps = boundedInteger(parsed.one("--max-steps") ?? "12", "--max-steps", 1, 50);
  const interactive =
    !json && (dependencies.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY));
  const promptForTaskPolicy = interactive && !parsed.has("--yes");
  const maxPerTask = usdOption(
    parsed.one("--max-per-task") ??
      ((promptForTaskPolicy
        ? await visibleLine(`Max per task in USD [${defaultMaxPerTask}]: `, dependencies)
        : "") ||
        String(defaultMaxPerTask)),
    "--max-per-task",
  );
  const autoReleaseBelow = usdOption(
    parsed.one("--auto-release-below") ??
      ((promptForTaskPolicy
        ? await visibleLine(
            `Auto-release below in USD [${DEFAULT_AUTO_RELEASE_BELOW_USD}]: `,
            dependencies,
          )
        : "") ||
        String(DEFAULT_AUTO_RELEASE_BELOW_USD)),
    "--auto-release-below",
  );
  const spendCaps = { perCallAtomic: maxPerCall.atomic, perDayAtomic: callBudget.atomic };
  const commandIo = json ? { stdout: () => undefined, stderr: io.stderr } : io;
  const profile: AgentProfile = {
    version: 1,
    name,
    wallet: name,
    model,
    instructions,
    verifiedOnly: !parsed.has("--include-unverified"),
    approveAboveUsd: approveAbove.number,
    maxPerTaskUsd: maxPerTask.number,
    autoReleaseBelowUsd: autoReleaseBelow.number,
    maxSteps,
    tools: [...agentToolNames],
    grants: [],
    paused: false,
    createdAt: (dependencies.now?.() ?? new Date()).toISOString(),
  };
  const readPolicy = () =>
    taskPolicyForWallet({
      directory: initialStore.home,
      wallet: name,
      schema: registeredAgentProfileSchema,
      warn: io.stderr,
    });
  // This receipt only restricts a retry. The account itself carries the requested
  // limits from registration, so the receipt cannot authorize a limit increase.
  const pending = join(paths.agentsDir, `.${name}.creating`);
  const receipt = (address: string, createdAt: string) => JSON.stringify({ address, createdAt });
  const readReceipt = () =>
    readFile(pending, "utf8").catch((error: unknown) => {
      if (isMissingFile(error)) return undefined;
      throw error;
    });
  let created: Awaited<ReturnType<typeof walletCreateCommand>> | undefined;
  if (!owned) {
    await withTaskPolicyLock(initialStore.home, async () => {
      if ((await readReceipt()) !== undefined)
        throw new UsageError(
          `Unfinished setup for ${name}. Inspect ${pending} and the account before retrying.`,
        );
      if (
        (await profileFileExists(paths.agentsDir, name)) ||
        (await readPolicy()).source === "agent-profile"
      )
        throw new UsageError(`Account name ${name} is already used by an agent profile.`);
      await mkdir(paths.agentsDir, { recursive: true, mode: 0o700 });
    });
    // Never hold the policy lock across vault access or the recovery prompt.
    created = await walletCreateCommand(
      [name, "--label", name],
      json,
      commandIo,
      dependencies,
      {
        spendCaps,
        taskPolicy: {
          maxPerTaskUsd: profile.maxPerTaskUsd,
          approveAboveUsd: profile.approveAboveUsd,
        },
      },
      (address, createdAt) =>
        writeFile(pending, receipt(address, createdAt), { flag: "wx", mode: 0o600 }),
    );
  }
  let clearedAccountTaskLimits = false;
  const keptAccountTaskLimits = await withTaskPolicyLock(initialStore.home, async () => {
    if (await profileFileExists(paths.agentsDir, name)) {
      throw new Error(`Agent ${name} already exists.`);
    }
    await initialStore.reload();
    const taskPolicy = await readPolicy();
    const expected = created ? receipt(created.address, created.createdAt) : await readReceipt();
    const options = {
      maxPerTaskUsd: `--max-per-task ${maxPerTask.text}`,
      approveAboveUsd: `--approve-above ${approveAbove.text}`,
      perCallAtomic: `--max-per-call ${maxPerCall.text}`,
      perDayAtomic: `--call-budget ${callBudget.text}`,
      ceilingAtomic: "--ceiling",
    };
    const retry = [...argv, ...(json ? ["--json"] : [])]
      .map((arg) => (/^[a-zA-Z0-9_./-]+$/u.test(arg) ? arg : `'${arg.replace(/'/gu, "'\\''")}'`))
      .join(" ");
    const writeProfile = dependencies.agent?.writeAgentProfile ?? writeAgentProfile;
    let previousTaskLimits: Parameters<typeof formatTaskLimits>[0] | undefined;
    const entry = await initialStore.updateAccountLimits(
      name,
      async (current) => {
        const isCreatedAccount =
          expected !== undefined &&
          (await readVaultFileUnlocked(join(initialStore.home, "vault.json"))).accounts.some(
            (account) =>
              account.name === name &&
              account.kind === "derived" &&
              receipt(account.address, current.createdAt) === expected,
          );
        const currentTaskPolicy =
          taskPolicy?.source === "agent-profile"
            ? taskPolicy
            : taskLimitsWithoutProfile(current.taskPolicy);
        const raises = checkLimitRaises(
          { ...current.spendCaps, ...currentTaskPolicy },
          { ...(isCreatedAccount ? {} : spendCaps), ...profile },
          dependencies,
          `vapi agent create ${retry}`,
          (raised) => {
            const perCall = raised.includes("perCallAtomic")
              ? `${formatUsdc(BigInt(current.spendCaps.perCallAtomic))} USD per call, `
              : "";
            return `Account ${name} already exists, and ${raised.map((limit) => options[limit]).join(", ")} would raise what it has now: ${currentTaskPolicy.maxPerTaskUsd} USD per task, approval above ${currentTaskPolicy.approveAboveUsd} USD, ${perCall}${formatUsdc(BigInt(current.spendCaps.perDayAtomic))} USD per day. Raising a limit is a decision for a person.`;
          },
        );
        // A person may have accepted defaults shown before another command
        // tightened them. Never treat that decision as approval of a new raise.
        if (raises.length) {
          const original = {
            ...owned?.spendCaps,
            ...taskLimitsWithoutProfile(owned?.taskPolicy),
          };
          const latest = { ...current.spendCaps, ...currentTaskPolicy };
          if (
            !owned ||
            owned.createdAt !== current.createdAt ||
            raises.some((limit) => limit !== "ceilingAtomic" && original[limit] !== latest[limit])
          ) {
            throw new UsageError(
              `Limits changed during agent creation for ${name}. Check the current limits and retry.`,
            );
          }
        }
        if (expected !== undefined && !isCreatedAccount)
          throw new UsageError(
            `Account ${name} changed during setup. Inspect ${pending} and the account before retrying.`,
          );
        if (taskPolicy?.source === "agent-profile")
          throw new UsageError(`Account ${name} already has an agent profile.`);
        if (isCreatedAccount) {
          if (
            current.taskPolicy?.maxPerTaskUsd !== profile.maxPerTaskUsd ||
            current.taskPolicy.approveAboveUsd !== profile.approveAboveUsd
          )
            throw new UsageError(
              `Task limits changed during setup for ${name}. Retry with the current task limits.`,
            );
          // A retry can follow an owner tightening limits. Preserve that fallback
          // when the profile is revoked, without reapplying the original spend caps.
          return {
            taskPolicy: created
              ? null
              : (accountTaskLimitsUnderProfile(current.taskPolicy) ?? null),
          };
        }
        previousTaskLimits = taskPolicy;
        // Keep limits that were tighter than the defaults for when the profile is removed.
        const kept = accountTaskLimitsUnderProfile(current.taskPolicy);
        clearedAccountTaskLimits = JSON.stringify(kept) !== JSON.stringify(current.taskPolicy);
        return {
          spendCaps,
          ...(clearedAccountTaskLimits ? { taskPolicy: kept ?? null } : {}),
        };
      },
      () => writeProfile(paths.directory, profile, agentProfileOptions),
    );
    if (expected !== undefined) await unlink(pending);
    if (previousTaskLimits !== undefined) {
      const { ceilingUsd } = ceilingCapsJson(initialStore.ceilingCaps(name));
      const ceiling = ceilingUsd === "off" ? "off" : `${ceilingUsd} USDC`;
      await recordAudit(dependencies, "wallet.caps", {
        wallet: name,
        detail: `${formatCaps(entry.spendCaps)}, ceiling ${ceiling}`,
      });
      if (!json) {
        const address = await initialStore.readAddress(name);
        io.stdout(walletHeader({ name, ...(address === undefined ? {} : { address }) }));
        io.stdout(
          [
            `Spend caps updated for ${name}.`,
            `Spend caps: ${formatCaps(entry.spendCaps)}`,
            `Ceiling: ${ceiling}`,
            `Task limits: ${formatTaskLimits(previousTaskLimits)}`,
          ].join("\n"),
        );
      }
    }
    return entry.taskPolicy;
  });
  if (keptAccountTaskLimits)
    io.stderr(
      `Account ${name} keeps the task limits its owner set below the defaults. When the agent profile is removed it returns to ${keptAccountTaskLimits.maxPerTaskUsd ?? DEFAULT_MAX_PER_TASK_USD} USD per task and approval above ${keptAccountTaskLimits.approveAboveUsd ?? 0.5} USD. The agent profile holds the limits now: ${profile.maxPerTaskUsd} USD per task, approval above ${profile.approveAboveUsd} USD.`,
    );
  else if (clearedAccountTaskLimits)
    io.stderr(
      `The task limits set for account ${name} with vapi accounts caps were cleared. The agent profile holds them now: ${profile.maxPerTaskUsd} USD per task, approval above ${profile.approveAboveUsd} USD.`,
    );
  await runLoginFlow(["--account", name, "--label", name], json, commandIo, dependencies, {
    routerAllowanceUsd: routerBudget.number,
  });

  const target = await targetWallet(explicitWallet(name), dependencies);
  if (target.address === undefined) {
    throw new Error(`Wallet ${name} has no readable address.`);
  }
  const fundingHint = `Fund it: send a few USDC on Base to ${target.address} (vapi fund --account ${name})`;
  if (json) {
    io.stdout(
      JSON.stringify({
        name: profile.name,
        wallet: profile.wallet,
        address: target.address,
        model: profile.model,
        verifiedOnly: profile.verifiedOnly,
        approveAboveUsd: profile.approveAboveUsd,
        maxPerTaskUsd: profile.maxPerTaskUsd,
        autoReleaseBelowUsd: profile.autoReleaseBelowUsd,
        maxSteps: profile.maxSteps,
        spendCaps: target.entry.spendCaps,
        routerAllowanceUsd: routerBudget.number,
        ...(clearedAccountTaskLimits ? { clearedAccountTaskLimits: true } : {}),
        fundingHint,
      }),
    );
    return;
  }
  io.stdout(fundingHint);
}

async function runCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--budget", "--runtime", "--result-file"]),
    booleanOptions: new Set(["--detach"]),
    maximumPositionals: 2,
  });
  const name = assertWalletName(required(parsed.positionals[0], "<name>", RUN_USAGE));
  const task = required(parsed.positionals[1], "<task>", RUN_USAGE);
  const budgetValue = parsed.one("--budget");
  const runtimeValue = parsed.one("--runtime");
  const resultFile = parsed.one("--result-file");
  const detached = parsed.has("--detach");
  const budgetOption =
    budgetValue === undefined ? undefined : positiveUsdOption(budgetValue, "--budget");
  if (runtimeValue !== undefined && !detached) {
    throw new UsageError(`--runtime requires --detach.\n${RUN_USAGE}`);
  }
  const kind = parseRuntimeKind(runtimeValue);
  if (detached && resultFile !== undefined) {
    throw new UsageError(`--detach and --result-file cannot be used together.\n${RUN_USAGE}`);
  }
  const environment = getEnvironment(dependencies);
  const runIo =
    resultFile === undefined
      ? io
      : {
          stdout: (message: string) => io.stdout(redactDetachedRunText(message, environment)),
          stderr: (message: string) => io.stderr(redactDetachedRunText(message, environment)),
        };
  const configuredRunId = environmentRunId(environment, "VAPI_RUN_ID");
  const parentRunId = environmentRunId(environment, "VAPI_PARENT_RUN_ID");
  const paths = getVapiPaths();
  const readProfile = dependencies.agent?.readAgentProfile ?? readAgentProfile;
  const profile = await readProfile(paths.directory, name, agentProfileOptions);
  if (profile.paused) {
    const message = `Agent ${name} is paused. Run vapi agent resume ${name}.`;
    const result = { error: message, exitCode: 1 };
    if (resultFile !== undefined) {
      await writeJsonAtomic(resultFile, { v: 1, exitCode: 1, result }, { mode: 0o600 });
    }
    if (json) runIo.stdout(JSON.stringify(result));
    else runIo.stderr(message);
    return 1;
  }

  const runId = configuredRunId ?? createRunId();
  if (detached) {
    const runtime = resolveRuntime(kind, paths.directory, dependencies);
    const record = await startDetachedRun({
      home: paths.directory,
      runtime,
      member: { account: name, profile: name },
      run: {
        runId,
        task,
        mode: "agent",
        ...(budgetValue === undefined ? {} : { budgetUsd: budgetValue }),
        ...(parentRunId === undefined ? {} : { parentRunId }),
      },
      env: environment,
      ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
    });
    const result = {
      detached: true,
      runId: record.runId,
      kind: record.kind,
      state: record.state,
      log: runLogPath(paths.directory, record.runId),
    };
    if (json) io.stdout(JSON.stringify(result));
    else {
      io.stdout(`${record.runId} started (${record.kind})`);
      io.stdout(`Log: ${result.log}`);
    }
    return 0;
  }

  const budget =
    budgetOption === undefined
      ? undefined
      : createRunBudget({ id: runId, limitAtomic: BigInt(budgetOption.atomic) });
  // A detached each-mode swarm member arrives with VAPI_SWARM: attribute its receipts to the
  // swarm and drop the treasury grants, exactly as the attached each mode does.
  const swarmName = environmentSwarm(environment);
  let runProfile = profile;
  if (swarmName !== undefined) {
    const swarm = await readSwarm(paths.directory, swarmName);
    const member = swarm.members.find((candidate) => candidate.account === name);
    if (swarm.treasury.account === name || member === undefined) {
      throw new UsageError(
        `Agent ${name} is not a validated member of swarm ${swarmName}. Refusing to run.`,
      );
    }
    if (profile.wallet !== member.account) {
      throw new UsageError(
        `Agent ${name} is member ${member.account} of swarm ${swarmName}, but its profile selects ${profile.wallet}. Refusing to run.`,
      );
    }
    runProfile = {
      ...profile,
      wallet: member.account,
      grants: profile.grants.filter((grant) => grant !== "delegate" && grant !== "allocate"),
    };
  }
  const runMeta =
    swarmName === undefined
      ? parentRunId === undefined
        ? undefined
        : { parentRunId }
      : { swarm: swarmName, member: name, ...(parentRunId === undefined ? {} : { parentRunId }) };
  const runDependencies = await buildAgentRunDeps({
    profile: runProfile,
    runId,
    ...(budget === undefined ? {} : { budget }),
    ...(runMeta === undefined ? {} : { runMeta }),
    approvals: "tty",
    json,
    io: runIo,
    dependencies,
  });
  const execute = dependencies.agent?.runAgent ?? runAgent;
  const executed = await execute(task, runDependencies);
  const result = resultFile === undefined ? executed : redactAgentRunResult(executed, environment);
  // The result is already redacted. Human-readable lines keep the redacting output, which also
  // reads a JSON-shaped line; only a restored settlement hash, which it would erase, goes around it.
  if (!json) printAgentRefills(result, runIo, io);
  const exitCode = result.stoppedBecause.reason === "finished" ? 0 : 1;

  if (resultFile !== undefined) {
    await writeJsonAtomic(resultFile, { v: 1, exitCode, result }, { mode: 0o600 });
  }

  if (json) {
    // With a result file this line gets the same second pass as every other line of the run;
    // the settlement hashes that pass erases are restored after it.
    io.stdout(
      JSON.stringify(resultFile === undefined ? result : redactAgentRunResult(result, environment)),
    );
  } else if (result.stoppedBecause.reason === "finished") {
    runIo.stdout(result.answer ?? "");
  } else {
    runIo.stderr(result.stoppedBecause.detail ?? result.stoppedBecause.reason);
  }
  return exitCode;
}

function environmentSwarm(environment: NodeJS.ProcessEnv): string | undefined {
  // Only a detached child (started with VAPI_RUN_ID) is a swarm member run;
  // a VAPI_SWARM left in an ordinary shell must not change an attached run.
  if (environment.VAPI_RUN_ID === undefined) return undefined;
  const value = environment.VAPI_SWARM;
  if (value === undefined) return undefined;
  if (!SWARM_NAME_PATTERN.test(value)) {
    throw new UsageError("VAPI_SWARM must be a valid swarm name.");
  }
  return value;
}

function environmentRunId(
  environment: NodeJS.ProcessEnv,
  variable: "VAPI_RUN_ID" | "VAPI_PARENT_RUN_ID",
): string | undefined {
  const value = environment[variable];
  if (value === undefined) return undefined;
  if (!isRunId(value)) {
    throw new UsageError(`${variable} must match run_<24 lowercase hexadecimal characters>.`);
  }
  return value;
}

async function listCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 0 });
  const paths = getVapiPaths();
  const listProfiles = dependencies.agent?.listAgentProfiles ?? listAgentProfiles;
  const readLedger = dependencies.agent?.readSpendLedgerRows ?? readSpendLedgerRows;
  const profiles = await listProfiles(paths.directory, {
    warn: io.stderr,
    ...agentProfileOptions,
  });
  const store = await openWalletStore(dependencies);
  const now = dependencies.now?.() ?? new Date();
  const ledger = await readLedger(paths.ledger, now);
  const readUsage = dependencies.router?.routerUsage ?? routerUsage;
  // An unreadable config must not hide the local profiles either.
  const fetchImpl = await loadCommandFetch(dependencies, paths.config).catch(() =>
    commandFetch(dependencies, {}),
  );
  const rows = await Promise.all(
    profiles.map(async (profile) => {
      const address = await store.readAddress(profile.wallet);
      const entry = store.entry(profile.wallet);
      const spentAtomic =
        ledger.find((candidate) => candidate.wallet === profile.wallet)?.spentAtomic ?? "0";
      let routerRemainingTodayUsd: number | "—" = "—";
      try {
        const usage = await readUsage({
          secrets: getSecretStore(dependencies),
          wallets: store,
          wallet: assertWalletName(profile.wallet),
          fetchImpl,
        });
        routerRemainingTodayUsd = usage.compute.remainingTodayUsd;
      } catch {
        // A broken or absent link should not hide the local profiles.
      }
      return {
        name: profile.name,
        wallet: profile.wallet,
        ...(address === undefined ? {} : { address }),
        linkedOwner: entry?.link ? shortAddress(entry.link.owner) : "not linked",
        model: profile.model,
        paused: profile.paused,
        date: utcDateKey(now),
        callSpentTodayUsd: Number(spentAtomic) / 1_000_000,
        routerRemainingTodayUsd,
      };
    }),
  );
  if (json) {
    io.stdout(JSON.stringify(rows));
    return;
  }
  io.stdout(
    [
      "NAME\tWALLET ADDRESS\tLINKED OWNER\tMODEL\tPAUSED\tCALL TODAY\tROUTER LEFT TODAY",
      ...rows.map((row) =>
        [
          row.name,
          row.address ?? "unreadable",
          row.linkedOwner,
          row.model,
          row.paused ? "yes" : "no",
          `$${row.callSpentTodayUsd.toFixed(2)}`,
          row.routerRemainingTodayUsd === "—" ? "—" : `$${row.routerRemainingTodayUsd.toFixed(2)}`,
        ].join("\t"),
      ),
    ].join("\n"),
  );
}

async function showCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 1 });
  const name = assertWalletName(
    required(parsed.positionals[0], "<name>", "Usage: vapi agent show <name> [--json]"),
  );
  const paths = getVapiPaths();
  const readProfile = dependencies.agent?.readAgentProfile ?? readAgentProfile;
  const profile = await readProfile(paths.directory, name, agentProfileOptions);
  const store = await openWalletStore(dependencies);
  const spendCaps = store.has(profile.wallet)
    ? await spendCapsForWallet(store, assertWalletName(profile.wallet))
    : null;
  const result = {
    name: profile.name,
    wallet: profile.wallet,
    model: profile.model,
    paused: profile.paused,
    verifiedOnly: profile.verifiedOnly,
    approveAboveUsd: profile.approveAboveUsd,
    maxPerTaskUsd: profile.maxPerTaskUsd,
    autoReleaseBelowUsd: profile.autoReleaseBelowUsd,
    maxSteps: profile.maxSteps,
    tools: profile.tools,
    grants: profile.grants,
    spendCaps,
  };
  if (json) {
    io.stdout(JSON.stringify(result));
    return;
  }
  io.stdout(
    [
      `Name: ${profile.name}`,
      `Wallet: ${profile.wallet}`,
      `Model: ${profile.model}`,
      `Paused: ${profile.paused ? "yes" : "no"}`,
      `Verified only: ${profile.verifiedOnly ? "yes" : "no"}`,
      `Approve above: ${usd(profile.approveAboveUsd, 2)}`,
      `Max per task: ${usd(profile.maxPerTaskUsd, 2)}`,
      `Auto-release below: ${usd(profile.autoReleaseBelowUsd, 2)}`,
      `Max steps: ${profile.maxSteps}`,
      `Tools: ${profile.tools.join(", ")}`,
      `Grants: ${profile.grants.join(", ")}`,
      `Per call: ${spendCaps === null ? "unavailable" : usd(Number(spendCaps.perCallAtomic) / 1_000_000, 2)}`,
      `Per day: ${spendCaps === null ? "unavailable" : usd(Number(spendCaps.perDayAtomic) / 1_000_000, 2)}`,
    ].join("\n"),
  );
}

async function setPausedCommand(
  argv: string[],
  paused: boolean,
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const action = paused ? "pause" : "resume";
  const parsed = parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 1 });
  const name = assertWalletName(
    required(parsed.positionals[0], "<name>", `Usage: vapi agent ${action} <name>`),
  );
  const paths = getVapiPaths();
  const readProfile = dependencies.agent?.readAgentProfile ?? readAgentProfile;
  const writeProfile = dependencies.agent?.writeAgentProfile ?? writeAgentProfile;
  await withTaskPolicyLock(paths.directory, async () => {
    const profile = await readProfile(paths.directory, name, agentProfileOptions);
    await writeProfile(paths.directory, { ...profile, paused }, agentProfileOptions);
  });
  const state = paused ? "paused" : "resumed";
  io.stdout(json ? JSON.stringify({ name, paused }) : `Agent ${name} ${state}.`);
}

async function revokeCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 1 });
  const name = assertWalletName(
    required(parsed.positionals[0], "<name>", "Usage: vapi agent revoke <name>"),
  );
  const paths = getVapiPaths();
  const readProfile = dependencies.agent?.readAgentProfile ?? readAgentProfile;
  const removeProfile = dependencies.agent?.removeAgentProfile ?? removeAgentProfile;
  const readTarget = async () => {
    const profile = await readProfile(paths.directory, name, agentProfileOptions);
    const target = await targetWallet(explicitWallet(profile.wallet), dependencies);
    const profiles = (
      await listAgentProfiles(paths.directory, { ...agentProfileOptions, warn: io.stderr })
    ).filter((candidate) => candidate.wallet === profile.wallet);
    const remaining = profiles.slice();
    const index = remaining.findIndex(
      (candidate) => JSON.stringify(candidate) === JSON.stringify(profile),
    );
    if (index !== -1) remaining.splice(index, 1);
    checkTaskPolicyTransition(
      profiles,
      remaining,
      target.entry.taskPolicy,
      dependencies,
      `vapi agent revoke ${name}`,
    );
    return target;
  };
  const initial = await readTarget();
  let balance: string | undefined;
  let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
  try {
    config = await loadConfig(paths.config, process.env, { notice: io.stderr });
    balance = await baseBalance(initial.address, config, dependencies);
  } catch {
    // Revocation and local credential removal must not depend on a balance read.
  }
  const forget = dependencies.agentLink?.forgetAgentLink ?? forgetAgentLink;
  const { target, revoked } = await withTaskPolicyLock(paths.directory, async () => {
    const target = await readTarget();
    try {
      const revoked =
        (await forget({
          secrets: getSecretStore(dependencies),
          wallets: target.store,
          wallet: target.name,
          // An unreadable config keeps the address check on rather than block revocation.
          fetchImpl: commandFetch(dependencies, config ?? {}),
          home: paths.directory,
        })) === true;
      return { target, revoked };
    } finally {
      await removeProfile(paths.directory, name);
    }
  });
  const owner = target.entry.link?.owner;
  if (target.address !== initial.address) balance = undefined;
  const sweep = `vapi sweep ${owner ?? "<address>"} --account ${target.name}`;
  if (!json && !revoked) io.stdout(UNCONFIRMED_REVOCATION_MESSAGE);
  const message =
    balance === undefined
      ? `The wallet ${target.name} still holds funds. Send it back with ${sweep}.`
      : `The wallet ${target.name} still holds $${balance}. Send it back with ${sweep}.`;
  io.stdout(
    json
      ? JSON.stringify({
          name,
          wallet: target.name,
          revoked,
          walletKept: true,
          ...(balance === undefined ? {} : { balanceUsd: balance }),
          message,
        })
      : message,
  );
}

async function baseBalance(
  address: string | undefined,
  config: Awaited<ReturnType<typeof loadConfig>>,
  dependencies: CliDependencies,
): Promise<string | undefined> {
  if (address === undefined) return undefined;
  try {
    const readWallet = dependencies.agent?.getWallet ?? getWallet;
    const wallet = await readWallet(address as `0x${string}`, config, {
      ...(dependencies.fetchImpl === undefined ? {} : { fetchImpl: dependencies.fetchImpl }),
    });
    const base = wallet.balances.find((candidate) => candidate.network === BASE_MAINNET_CAIP2);
    return base?.usdcAtomic === null || base?.usdcAtomic === undefined
      ? undefined
      : formatUsdc(BigInt(base.usdcAtomic));
  } catch {
    return undefined;
  }
}

async function profileFileExists(directory: string, name: string): Promise<boolean> {
  try {
    await stat(join(directory, `${name}.json`));
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function boundedInteger(value: string, option: string, minimum: number, maximum: number): number {
  if (!/^\d+$/u.test(value)) {
    throw new UsageError(`${option} must be a whole number from ${minimum} to ${maximum}.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new UsageError(`${option} must be a whole number from ${minimum} to ${maximum}.`);
  }
  return parsed;
}

function required(value: string | undefined, argument: string, usage: string): string {
  if (value === undefined || value.length === 0) {
    throw new UsageError(`Missing ${argument}.\n${usage}`);
  }
  return value;
}

function shortAddress(address: string): string {
  return address.length <= 12 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`;
}
