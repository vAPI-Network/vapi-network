import {
  addSwarmMember,
  ARC_MAINNET_CAIP2,
  assertWalletName,
  BASE_MAINNET_CAIP2,
  createPublicFetch,
  createRunId,
  dissolveSwarm,
  formatUsdc,
  fundSwarm,
  getDefaultConfig,
  getVapiPaths,
  isMissingFile,
  isRunId,
  leaveSwarm,
  loadConfig,
  readSwarm,
  rebalanceSwarm,
  setupSwarm,
  SWARM_ROLE_PATTERN,
  SwarmError,
  swarmStatus,
  usdToAtomic,
  writeJsonAtomic,
  type AccountLinkOutcome,
  type SwarmCapitalDeps,
  type SwarmLegResult,
  type SwarmMovementResult,
  type SwarmSetupResult,
  type SwarmStrategy,
  type VapiConfig,
} from "@vapi-network/core";
import {
  listRunRecords,
  redactRunText,
  refreshRunRecord,
  runSwarm,
  RuntimeError,
  startDetachedSwarmRun,
  stopRun,
  summarizeRunRecord,
  type AgentEvent,
  type DetachedRunSummary,
  type RunRecord,
  type SwarmRunMemberResult,
  type SwarmRunMode,
  type SwarmRunResult,
} from "@vapi-network/mcp";

import { buildAgentRunDeps } from "./agent-run.js";
import { parseArguments, requiredPositional, UsageError } from "../../args.js";
import { getEnvironment, type CliDependencies, type CliIo } from "../../cli-context.js";
import { registryBaseUrl } from "../../registry.js";
import { redactDetachedRunValue } from "./run-redaction.js";
import { parseRuntimeKind, resolveRuntime } from "./runtime-local.js";
import { getSecretStore, openWalletStore, unlockTarget } from "../../wallet-session.js";

const SWARM_USAGE =
  "Usage: vapi swarm [create|add|remove|fund|rebalance|status|dissolve|run|runs|stop] …";
const CREATE_USAGE =
  "Usage: vapi swarm create <name> [--agents <n>|--roles <a,b,c>] [--fund <usd> --from <account>] [--strategy <targets|even|weights>] [--targets <role=usd,...>] [--caps <perCall>/<perDay>] [--treasury-caps <perCall>/<perDay>] [--network <base|arc>] [--model <id>] [--no-wait] [--json]";
const ADD_USAGE = "Usage: vapi swarm add <name> <role> [--json]";
const REMOVE_USAGE = "Usage: vapi swarm remove <name> <member> [--json]";
const FUND_USAGE = "Usage: vapi swarm fund <name> <usd> [--from <account>] [--json]";
const REBALANCE_USAGE = "Usage: vapi swarm rebalance <name> [--targets <role=usd,...>] [--json]";
const STATUS_USAGE = "Usage: vapi swarm status <name> [--json]";
const DISSOLVE_USAGE = "Usage: vapi swarm dissolve <name> [--json]";
const RUN_USAGE =
  'Usage: vapi swarm run <name> "<task>" [--mode lead|each] [--lead <member>] [--budget <usd>] [--draw <usd>] [--detach] [--runtime local] [--result-file <path>] [--json]';
const RUNS_USAGE = "Usage: vapi swarm runs <name> [--json]";
const STOP_USAGE =
  "Usage: vapi swarm stop <name> [<runId>|--all] [--confirm-worker-stopped] [--json]";

export async function swarmCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const subcommand = argv[0];
  const rest = argv.slice(1);
  switch (subcommand) {
    case "create":
      return await createCommand(rest, json, io, dependencies);
    case "add":
      return await addCommand(rest, json, io, dependencies);
    case "remove":
      return await removeCommand(rest, json, io, dependencies);
    case "fund":
      return await fundCommand(rest, json, io, dependencies);
    case "rebalance":
      return await rebalanceCommand(rest, json, io, dependencies);
    case "status":
      return await statusCommand(rest, json, io, dependencies);
    case "dissolve":
      return await dissolveCommand(rest, json, io, dependencies);
    case "run":
      return await runCommand(rest, json, io, dependencies);
    case "runs":
      return await runsCommand(rest, json, io, dependencies);
    case "stop":
      return await stopCommand(rest, json, io, dependencies);
    default:
      throw new UsageError(
        subcommand === undefined
          ? SWARM_USAGE
          : `Unknown swarm subcommand ${JSON.stringify(subcommand)}. ${SWARM_USAGE}`,
      );
  }
}

async function createCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set([
      "--agents",
      "--roles",
      "--fund",
      "--from",
      "--strategy",
      "--targets",
      "--caps",
      "--treasury-caps",
      "--network",
      "--model",
    ]),
    booleanOptions: new Set(["--no-wait"]),
    maximumPositionals: 1,
  });
  const name = requiredPositional(parsed.positionals[0], "<name>", CREATE_USAGE);
  const agentsValue = parsed.one("--agents");
  const rolesValue = parsed.one("--roles");
  if (agentsValue !== undefined && rolesValue !== undefined) {
    throw new UsageError(`--agents and --roles cannot be used together.\n${CREATE_USAGE}`);
  }
  const fundAmount = parsed.one("--fund");
  const fromValue = parsed.one("--from");
  if (fundAmount !== undefined && fromValue === undefined) {
    throw new UsageError(`--fund requires --from <account>.\n${CREATE_USAGE}`);
  }
  if (fundAmount === undefined && fromValue !== undefined) {
    throw new UsageError(`--from requires --fund <usd>.\n${CREATE_USAGE}`);
  }

  const agents = parseAgents(agentsValue, CREATE_USAGE);
  const roles = parseRoles(rolesValue, CREATE_USAGE);
  const strategy = parseStrategy(parsed.one("--strategy"), CREATE_USAGE);
  const targetsUsd = parseTargets(parsed.one("--targets"), CREATE_USAGE);
  const caps = parseCaps(parsed.one("--caps"), "--caps", CREATE_USAGE);
  const treasuryCaps = parseCaps(parsed.one("--treasury-caps"), "--treasury-caps", CREATE_USAGE);
  const network = parseNetwork(parsed.one("--network"), CREATE_USAGE);
  if (fundAmount !== undefined) assertPositiveCents(fundAmount, "--fund", CREATE_USAGE);
  const from = fromValue === undefined ? undefined : assertWalletName(fromValue);
  const context = await commandContext(dependencies, io);
  const awaitApproval = !parsed.has("--no-wait");
  const setup = await setupSwarm({
    store: context.store,
    secrets: context.secrets,
    apiBase: context.apiBase,
    name,
    surface: "cli",
    awaitApproval,
    ...(agents === undefined ? {} : { agents }),
    ...(roles === undefined ? {} : { roles }),
    ...(strategy === undefined ? {} : { strategy }),
    ...(targetsUsd === undefined ? {} : { targetsUsd }),
    ...(caps === undefined ? {} : { caps }),
    ...(treasuryCaps === undefined ? {} : { treasuryCaps }),
    ...(network === undefined ? {} : { network }),
    ...(parsed.one("--model") === undefined ? {} : { model: parsed.one("--model")! }),
    ...(context.fetchImpl === undefined ? {} : { fetchImpl: context.fetchImpl }),
    ...(dependencies.agentLink?.startDeviceLink === undefined
      ? {}
      : { startDeviceLink: dependencies.agentLink.startDeviceLink }),
    ...(dependencies.agentLink?.pollDeviceLink === undefined
      ? {}
      : { pollDeviceLink: dependencies.agentLink.pollDeviceLink }),
    sleep: referencedSleep,
    env: getEnvironment(dependencies),
    ...(dependencies.hostname === undefined ? {} : { hostname: dependencies.hostname() }),
    ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
  });
  const links = await finishSetup(setup, awaitApproval, json, io);
  let fund: Awaited<ReturnType<typeof fundSwarm>> | undefined;
  if (fundAmount !== undefined && from !== undefined) {
    fund = await fundSwarm(
      { name, amountUsd: fundAmount, from, setup: true },
      capitalDependencies(context, dependencies),
    );
    setup.swarm = await readSwarm(context.store.home, name);
  }
  if (json) {
    const { completions: _completions, ...safeSetup } = setup;
    void _completions;
    io.stdout(JSON.stringify({ ...safeSetup, links, ...(fund === undefined ? {} : { fund }) }));
  } else if (fund !== undefined) {
    printCapitalResult(fund, io);
  }
  const linksComplete = links.every((link) => link.linked);
  return linksComplete && (fund === undefined || fundComplete(fund)) ? 0 : 1;
}

async function addCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 2 });
  const name = requiredPositional(parsed.positionals[0], "<name>", ADD_USAGE);
  const role = requiredPositional(parsed.positionals[1], "<role>", ADD_USAGE);
  if (!SWARM_ROLE_PATTERN.test(role)) {
    throw new UsageError(`Invalid <role>.\n${ADD_USAGE}`);
  }
  const context = await commandContext(dependencies, io);
  const setup = await addSwarmMember({
    store: context.store,
    secrets: context.secrets,
    apiBase: context.apiBase,
    name,
    role,
    surface: "cli",
    ...(context.fetchImpl === undefined ? {} : { fetchImpl: context.fetchImpl }),
    ...(dependencies.agentLink?.startDeviceLink === undefined
      ? {}
      : { startDeviceLink: dependencies.agentLink.startDeviceLink }),
    ...(dependencies.agentLink?.pollDeviceLink === undefined
      ? {}
      : { pollDeviceLink: dependencies.agentLink.pollDeviceLink }),
    sleep: referencedSleep,
    env: getEnvironment(dependencies),
    ...(dependencies.hostname === undefined ? {} : { hostname: dependencies.hostname() }),
    ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
  });
  const links = await finishSetup(setup, true, json, io);
  if (json) {
    const { completions: _completions, ...safeSetup } = setup;
    void _completions;
    io.stdout(JSON.stringify({ ...safeSetup, links }));
  }
  return links.every((link) => link.linked) ? 0 : 1;
}

async function removeCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 2 });
  const name = requiredPositional(parsed.positionals[0], "<name>", REMOVE_USAGE);
  const member = assertWalletName(
    requiredPositional(parsed.positionals[1], "<member>", REMOVE_USAGE),
  );
  const context = await commandContext(dependencies, io);
  const result = await leaveSwarm({ name, member }, capitalDependencies(context, dependencies));
  outputCapital(result, json, io);
  return result.status === "left" ? 0 : 1;
}

async function fundCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--from"]),
    maximumPositionals: 2,
  });
  const name = requiredPositional(parsed.positionals[0], "<name>", FUND_USAGE);
  const amountUsd = requiredPositional(parsed.positionals[1], "<usd>", FUND_USAGE);
  assertPositiveCents(amountUsd, "<usd>", FUND_USAGE);
  const fromValue = parsed.one("--from");
  const context = await commandContext(dependencies, io);
  const result = await fundSwarm(
    {
      name,
      amountUsd,
      ...(fromValue === undefined ? {} : { from: assertWalletName(fromValue) }),
    },
    capitalDependencies(context, dependencies),
  );
  outputCapital(result, json, io);
  return fundComplete(result) ? 0 : 1;
}

async function rebalanceCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--targets"]),
    maximumPositionals: 1,
  });
  const name = requiredPositional(parsed.positionals[0], "<name>", REBALANCE_USAGE);
  const targetsUsd = parseTargets(parsed.one("--targets"), REBALANCE_USAGE);
  const context = await commandContext(dependencies, io);
  const result = await rebalanceSwarm(
    { name, ...(targetsUsd === undefined ? {} : { targetsUsd }) },
    capitalDependencies(context, dependencies),
  );
  outputCapital(result, json, io);
  return result.status === "balanced" ||
    result.status === "sent" ||
    (result.status === "resumed" &&
      result.movement?.legs.every((leg) => leg.status === "sent") === true)
    ? 0
    : 1;
}

async function statusCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 1 });
  const name = requiredPositional(parsed.positionals[0], "<name>", STATUS_USAGE);
  const context = await commandContext(dependencies, io);
  const result = await swarmStatus({
    store: context.store,
    name,
    config: context.config,
    ...(dependencies.swarm?.balanceReader === undefined
      ? {}
      : { balanceReader: dependencies.swarm.balanceReader }),
    ...(context.fetchImpl === undefined ? {} : { fetchImpl: context.fetchImpl }),
  });
  const runs = await swarmStatusRuns(context.store.home, name, dependencies);
  if (json) io.stdout(JSON.stringify({ ...result, runs }));
  else printStatus(result, io, runs);
  return 0;
}

async function dissolveCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 1 });
  const name = requiredPositional(parsed.positionals[0], "<name>", DISSOLVE_USAGE);
  const context = await commandContext(dependencies, io);
  const result = await dissolveSwarm({ name }, capitalDependencies(context, dependencies));
  outputCapital(result, json, io);
  return result.status === "dissolved" ? 0 : 1;
}

async function assertSwarmReachable(home: string, name: string): Promise<void> {
  try {
    await readSwarm(home, name);
  } catch (error) {
    if (!(error instanceof SwarmError && error.code === "swarm_not_found")) throw error;
    const records = await listRunRecords(home, { swarm: name });
    if (records.length > 0) return;
    throw error;
  }
}

async function runCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(["--mode", "--lead", "--budget", "--draw", "--runtime", "--result-file"]),
    booleanOptions: new Set(["--detach"]),
    maximumPositionals: 2,
  });
  const name = requiredPositional(parsed.positionals[0], "<name>", RUN_USAGE);
  const task = requiredPositional(parsed.positionals[1], "<task>", RUN_USAGE);
  const mode = parseRunMode(parsed.one("--mode"));
  const leadValue = parsed.one("--lead");
  const budgetUsd = parsed.one("--budget");
  const drawUsd = parsed.one("--draw");
  const runtimeValue = parsed.one("--runtime");
  const resultFile = parsed.one("--result-file");
  const detached = parsed.has("--detach");
  const kind = parseRuntimeKind(runtimeValue);
  if (budgetUsd !== undefined) assertPositiveCents(budgetUsd, "--budget", RUN_USAGE);
  if (drawUsd !== undefined) assertPositiveCents(drawUsd, "--draw", RUN_USAGE);
  if (runtimeValue !== undefined && !detached) {
    throw new UsageError(`--runtime requires --detach.\n${RUN_USAGE}`);
  }
  if (detached && resultFile !== undefined) {
    throw new UsageError(`--detach and --result-file cannot be used together.\n${RUN_USAGE}`);
  }
  const environment = getEnvironment(dependencies);
  const environmentRunId = environment.VAPI_RUN_ID;
  if (environmentRunId !== undefined && !isRunId(environmentRunId)) {
    throw new UsageError("VAPI_RUN_ID must match run_<24 lowercase hexadecimal characters>.");
  }
  const context = await commandContext(dependencies, io);
  if (detached) {
    const runtime = resolveRuntime(kind, context.store.home, dependencies);
    let useEnvironmentRunId = environmentRunId !== undefined;
    const result = await startDetachedSwarmRun(
      {
        name,
        task,
        mode,
        ...(leadValue === undefined ? {} : { lead: assertWalletName(leadValue) }),
        ...(budgetUsd === undefined ? {} : { budgetUsd }),
        ...(drawUsd === undefined ? {} : { drawUsd }),
      },
      {
        home: context.store.home,
        store: context.store,
        runtime,
        env: environment,
        ...(environmentRunId === undefined
          ? {}
          : {
              newRunId: () => {
                if (!useEnvironmentRunId) return createRunId();
                useEnvironmentRunId = false;
                return environmentRunId;
              },
            }),
        ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
      },
    );
    if (json) io.stdout(JSON.stringify(result));
    else printDetachedRunResult(name, result, io);
    return result.runs.length > 0 ? 0 : 1;
  }

  const execute = dependencies.swarm?.runSwarm ?? runSwarm;
  const eventOutput = json ? io.stderr : io.stdout;
  const executed = await execute(
    {
      name,
      task,
      mode,
      ...(leadValue === undefined ? {} : { lead: assertWalletName(leadValue) }),
      ...(budgetUsd === undefined ? {} : { budgetUsd }),
      ...(drawUsd === undefined ? {} : { drawUsd }),
      ...(environmentRunId === undefined ? {} : { runId: environmentRunId }),
    },
    {
      home: context.store.home,
      store: context.store,
      capital: capitalDependencies(context, dependencies),
      async status(statusName) {
        return await swarmStatus({
          store: context.store,
          name: statusName,
          config: context.config,
          ...(dependencies.swarm?.balanceReader === undefined
            ? {}
            : { balanceReader: dependencies.swarm.balanceReader }),
          fetchImpl: context.fetchImpl,
        });
      },
      async depsForMember(member, runOptions) {
        return await buildAgentRunDeps({
          profile: runOptions.profile,
          runId: runOptions.runId,
          budget: runOptions.budget,
          runMeta: runOptions.runMeta,
          approvals: runOptions.approvals,
          onEvent: (event) => {
            const message = formatSwarmEvent(event);
            if (message !== undefined) eventOutput(`${member.account}: ${message}`);
          },
          json,
          io,
          dependencies,
        });
      },
    },
  );
  const result =
    resultFile === undefined ? executed : redactDetachedRunValue(executed, environment);

  const ran = result.members.filter((member) => member.status !== "skipped");
  const exitCode = ran.length > 0 && ran.every((member) => member.status === "finished") ? 0 : 1;
  if (resultFile !== undefined) {
    await writeJsonAtomic(resultFile, { v: 1, exitCode, result }, { mode: 0o600 });
  }
  if (json) io.stdout(JSON.stringify(result));
  else printRunResult(result, io);
  return exitCode;
}

async function runsCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, { valueOptions: new Set(), maximumPositionals: 1 });
  const name = requiredPositional(parsed.positionals[0], "<name>", RUNS_USAGE);
  const context = await commandContext(dependencies, io);
  await assertSwarmReachable(context.store.home, name);
  const records = await refreshedSwarmRecords(context.store.home, name, dependencies);
  const runs = records.map(summarizeRunRecord);
  const warnings = runs.filter(
    (run) => (run.state === "starting" || run.state === "running") && run.detail !== undefined,
  );
  if (json) io.stdout(JSON.stringify({ swarm: name, runs }));
  else {
    printRunTable(runs, io);
    for (const run of runs) {
      if (run.state === "ended") io.stdout(`${run.runId}: ${run.detail}`);
    }
    for (const run of warnings) {
      io.stderr(
        run.state === "starting"
          ? `WARNING: ${run.runId} could not finish starting: ${run.detail}`
          : `WARNING: ${run.runId} is still running: ${run.detail}. Stop it with: vapi swarm stop ${name} ${run.runId}`,
      );
    }
  }
  return warnings.length > 0 ? 1 : 0;
}

async function stopCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<number> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set(),
    booleanOptions: new Set(["--all", "--confirm-worker-stopped"]),
    maximumPositionals: 2,
  });
  const name = requiredPositional(parsed.positionals[0], "<name>", STOP_USAGE);
  const runId = parsed.positionals[1];
  const all = parsed.has("--all");
  const confirmWorkerStopped = parsed.has("--confirm-worker-stopped");
  if ((runId === undefined) === !all) {
    throw new UsageError(`Provide exactly one of <runId> or --all.\n${STOP_USAGE}`);
  }
  if (all && confirmWorkerStopped) {
    throw new UsageError(`--confirm-worker-stopped requires one <runId>.\n${STOP_USAGE}`);
  }

  const context = await commandContext(dependencies, io);
  const home = context.store.home;
  await assertSwarmReachable(home, name);
  const records = await listRunRecords(home, { swarm: name });
  let targets: typeof records;
  if (all) {
    targets = records;
  } else {
    const target = records.find((record) => record.runId === runId);
    if (target === undefined) {
      throw new RuntimeError("run_not_found", `Run ${runId} was not found for swarm ${name}.`);
    }
    targets = [target];
  }

  const environment = getEnvironment(dependencies);
  const stopped: DetachedRunSummary[] = [];
  const unchanged: DetachedRunSummary[] = [];
  const failed: StopFailure[] = [];
  for (const record of targets) {
    if (record.kind !== "local") {
      failed.push({ runId: record.runId, member: record.member.account, error: record.detail });
      continue;
    }
    if (record.state !== "starting" && record.state !== "running" && record.state !== "unknown") {
      unchanged.push(summarizeRunRecord(record));
      continue;
    }
    const runtime = resolveRuntime(record.kind, home, dependencies);
    let updated: RunRecord;
    try {
      updated = await stopRun({
        home,
        runtime,
        record,
        ...(dependencies.now === undefined ? {} : { now: dependencies.now }),
        ...(confirmWorkerStopped ? { confirmWorkerStopped: true } : {}),
      });
    } catch (error) {
      // A failed stop stays unresolved; the other runs are still stopped.
      failed.push({
        runId: record.runId,
        member: record.member.account,
        error: redactRunText(error instanceof Error ? error.message : String(error), environment),
      });
      continue;
    }
    (updated.state === "stopped" ? stopped : unchanged).push(summarizeRunRecord(updated));
  }

  const result = { swarm: name, stopped, unchanged, failed };
  if (json) io.stdout(JSON.stringify(result));
  else printStopResult(result, io);
  return failed.length > 0 ? 1 : 0;
}

type StopFailure = { runId: string; member: string; error: string };

type LinkState = { account: string; linked: boolean; reason?: string };

async function finishSetup(
  result: SwarmSetupResult,
  wait: boolean,
  json: boolean,
  io: CliIo,
): Promise<LinkState[]> {
  if (!json) {
    for (const step of result.next) {
      if (step.kind === "caps") {
        io.stdout(`${step.account}: finish caps in the terminal with ${step.command}`);
      } else {
        io.stdout(
          [
            `${step.account}: enter ${step.userCode} at ${step.verificationUri}`,
            `Open: ${step.verificationUriComplete}`,
          ].join("\n"),
        );
      }
    }
  }

  const approvals = result.next.filter((step) => step.kind === "link");
  if (json && wait && approvals.length > 0) {
    // Waiting can last for the full device-code lifetime. Emit a JSON-lines
    // event first so callers can show the codes while they are still usable;
    // the command emits its final result after every completion settles.
    io.stdout(JSON.stringify({ status: "waiting_for_approval", next: approvals }));
  }

  const outcomes = new Map<string, AccountLinkOutcome>();
  if (wait) {
    const pending = [...result.completions];
    const settled = await Promise.allSettled(pending.map(([, completion]) => completion));
    settled.forEach((outcome, index) => {
      const account = pending[index]![0];
      outcomes.set(
        account,
        outcome.status === "fulfilled"
          ? outcome.value
          : { linked: false, reason: "failed", message: "The account link failed." },
      );
    });
  }

  const links = result.members.map((member): LinkState => {
    const outcome = outcomes.get(member.account);
    if (outcome?.linked === true) return { account: member.account, linked: true };
    if (outcome?.linked === false) {
      return { account: member.account, linked: false, reason: outcome.reason };
    }
    return { account: member.account, linked: member.linked };
  });
  if (!json) {
    for (const link of links) {
      io.stdout(
        `${link.account}: ${link.linked ? "linked" : link.reason === undefined ? "pending" : link.reason}`,
      );
    }
  }
  return links;
}

type CommandContext = {
  store: Awaited<ReturnType<typeof openWalletStore>>;
  secrets: ReturnType<typeof getSecretStore>;
  config: VapiConfig;
  apiBase: string;
  fetchImpl: typeof fetch;
};

async function commandContext(dependencies: CliDependencies, io: CliIo): Promise<CommandContext> {
  const store = await openWalletStore(dependencies);
  const configPath = getVapiPaths(store.home).config;
  let config: VapiConfig;
  try {
    config = await loadConfig(configPath, getEnvironment(dependencies), { notice: io.stderr });
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    config = getDefaultConfig(getEnvironment(dependencies));
  }
  return {
    store,
    secrets: getSecretStore(dependencies),
    config,
    apiBase: registryBaseUrl(config),
    fetchImpl:
      dependencies.fetchImpl ??
      createPublicFetch({ allowPrivateNetwork: config.allowPrivateNetwork ?? false }),
  };
}

function capitalDependencies(
  context: CommandContext,
  dependencies: CliDependencies,
): SwarmCapitalDeps {
  const { runSwarm: _runSwarm, ...capitalSeams } = dependencies.swarm ?? {};
  void _runSwarm;
  return {
    store: context.store,
    secrets: context.secrets,
    apiBase: context.apiBase,
    config: context.config,
    fetchImpl: context.fetchImpl,
    unlock: async (name) => {
      const resolved = context.store.resolve({ name, env: {} });
      const address = await context.store.readAddress(resolved.name);
      return (
        await unlockTarget(
          {
            store: context.store,
            ...resolved,
            ...(address === undefined ? {} : { address }),
          },
          dependencies,
        )
      ).account;
    },
    ...(dependencies.now === undefined ? {} : { now: () => dependencies.now!().getTime() }),
    ...capitalSeams,
    reconcileRuns: async ({ home, name }) => {
      await refreshedSwarmRecords(home, name, dependencies);
    },
  };
}

function outputCapital(result: { message: string }, json: boolean, io: CliIo): void {
  if (json) io.stdout(JSON.stringify(result));
  else printCapitalResult(result, io);
}

function printCapitalResult(result: { message: string }, io: CliIo): void {
  io.stdout(result.message);
  const value = result as {
    fund?: SwarmMovementResult;
    policy?: SwarmMovementResult | { movement?: SwarmMovementResult };
    movement?: SwarmMovementResult;
    movements?: SwarmMovementResult[];
  };
  const movements = [
    value.fund,
    value.policy === undefined
      ? undefined
      : "movementId" in value.policy
        ? value.policy
        : value.policy.movement,
    value.movement,
    ...(value.movements ?? []),
  ].filter((movement): movement is SwarmMovementResult => movement !== undefined);
  const legs = movements.flatMap((movement) => movement.legs);
  if (legs.length > 0) printLegs(legs, io);
}

function printLegs(legs: SwarmLegResult[], io: CliIo): void {
  const headings = ["From", "To", "Amount", "Purpose", "Status", "Transaction or reason"];
  const rows = legs.map((leg) => [
    leg.from,
    leg.to,
    `${leg.amountUsd} USDC`,
    leg.purpose,
    leg.status,
    leg.txHash ?? leg.reason ?? (leg.status === "unknown" ? "outcome unknown" : ""),
  ]);
  const widths = headings.map((heading, index) =>
    Math.max(heading.length, ...rows.map((row) => row[index]!.length)),
  );
  const line = (columns: string[]) =>
    columns
      .map((column, index) => column.padEnd(widths[index]!))
      .join("  ")
      .trimEnd();
  io.stdout(line(headings));
  for (const row of rows) io.stdout(line(row));
}

function printStatus(
  result: Awaited<ReturnType<typeof swarmStatus>>,
  io: CliIo,
  runs: readonly DetachedRunSummary[] = [],
): void {
  io.stdout(`Swarm ${result.swarm} (${result.strategy}, ${result.network})`);
  io.stdout(
    `Treasury ${result.treasury.account}: ${result.treasury.balanceUsd} USDC, ${result.treasury.linked ? "linked" : "not linked"}`,
  );
  for (const member of result.members) {
    io.stdout(
      `${member.account} (${member.role}): ${member.balanceUsd} USDC, ${member.linked ? "linked" : "not linked"}, net ${member.netUsd} USDC`,
    );
    for (const run of runs) {
      if (run.state !== "ended" && run.member === member.account) {
        io.stdout(`  running: ${run.runId} (${run.mode}, since ${run.startedAt})`);
      }
    }
  }
  for (const run of runs) {
    if (run.state === "ended") io.stdout(`  ended: ${run.runId}. ${run.detail}`);
  }
  for (const movement of result.openMovements) {
    io.stdout(
      `Open movement ${movement.id}: ${movement.pendingLegs} pending, ${movement.unknownLegs} unknown`,
    );
  }
}

async function refreshedSwarmRecords(home: string, name: string, dependencies: CliDependencies) {
  const records = await listRunRecords(home, { swarm: name });
  let runtime: ReturnType<typeof resolveRuntime> | undefined;
  const refreshed: typeof records = [];
  for (const record of records) {
    if (record.kind !== "local") {
      refreshed.push(record);
      continue;
    }
    runtime ??= resolveRuntime(record.kind, home, dependencies);
    refreshed.push(await refreshRunRecord(home, record, runtime, dependencies.now));
  }
  return refreshed;
}

async function swarmStatusRuns(
  home: string,
  name: string,
  dependencies: CliDependencies,
): Promise<DetachedRunSummary[]> {
  try {
    return (await refreshedSwarmRecords(home, name, dependencies))
      .filter(
        (record) =>
          record.state === "starting" || record.state === "running" || record.state === "ended",
      )
      .map(summarizeRunRecord);
  } catch {
    return [];
  }
}

function printDetachedRunResult(
  name: string,
  result: Awaited<ReturnType<typeof startDetachedSwarmRun>>,
  io: CliIo,
): void {
  for (const run of result.runs) {
    io.stdout(`${run.member}: ${run.runId} started (${run.kind})`);
  }
  for (const skipped of result.skipped) {
    io.stdout(`${skipped.member}: skipped (${skipped.reason})`);
  }
  io.stdout(`Follow with: vapi swarm runs ${name}`);
  io.stdout(`Stop with: vapi swarm stop ${name} --all`);
}

function printRunTable(runs: readonly DetachedRunSummary[], io: CliIo): void {
  const headings = ["MEMBER", "RUN ID", "MODE", "STATE", "STARTED", "ENDED"];
  const rows = runs.map((run) => [
    run.member,
    run.runId,
    run.mode,
    run.state,
    run.startedAt ?? "—",
    run.endedAt ?? "—",
  ]);
  const widths = headings.map((heading, index) =>
    Math.max(heading.length, ...rows.map((row) => row[index]!.length)),
  );
  const line = (columns: string[]) =>
    columns
      .map((column, index) => column.padEnd(widths[index]!))
      .join("  ")
      .trimEnd();
  io.stdout(line(headings));
  for (const row of rows) io.stdout(line(row));
}

function printStopResult(
  result: {
    stopped: DetachedRunSummary[];
    unchanged: DetachedRunSummary[];
    failed: StopFailure[];
  },
  io: CliIo,
): void {
  for (const run of result.stopped) io.stdout(`${run.runId}: stopped`);
  for (const run of result.unchanged) io.stdout(`${run.runId}: unchanged (${run.state})`);
  for (const run of result.failed) {
    io.stdout(`${run.runId}: stop failed (${run.member}): ${run.error}`);
  }
}

function printRunResult(result: SwarmRunResult, io: CliIo): void {
  for (const member of result.members) {
    io.stdout(
      [
        `${member.member} (${member.role}) — ${member.status}`,
        runMemberDetail(member),
        member.spentUsd === null
          ? `spent unknown of $${runUsd(member.budgetUsd)}`
          : `spent $${runUsd(member.spentUsd)} of $${runUsd(member.budgetUsd)}`,
      ].join("\n"),
    );
  }

  const headings = ["MEMBER", "BALANCE", "ALLOCATED IN", "SWEPT OUT", "NET"];
  const rows = result.net.map((member) => [
    member.member,
    `$${member.balanceUsd}`,
    `$${member.allocatedInUsd}`,
    `$${member.sweptOutUsd}`,
    `$${member.netUsd}`,
  ]);
  const widths = headings.map((heading, index) =>
    Math.max(heading.length, ...rows.map((row) => row[index]!.length)),
  );
  const line = (columns: string[]) =>
    columns
      .map((column, index) => column.padEnd(widths[index]!))
      .join("  ")
      .trimEnd();
  io.stdout(line(headings));
  for (const row of rows) io.stdout(line(row));
  io.stdout(`Draw used $${runUsd(result.drawUsedUsd)} of $${runUsd(result.drawLimitUsd)}`);
  if (result.netError !== undefined) io.stdout(`Note: ${result.netError}`);
}

function runMemberDetail(member: SwarmRunMemberResult): string {
  if (member.status === "finished") return member.answer ?? "Finished without an answer.";
  if (member.status === "skipped") return member.reason ?? "skipped";
  return (
    member.stoppedBecause?.detail ?? member.stoppedBecause?.reason ?? member.reason ?? member.status
  );
}

function runUsd(value: number): string {
  return formatUsdc(BigInt(Math.round(value * 1_000_000)));
}

function formatSwarmEvent(event: AgentEvent): string | undefined {
  if (event.type === "tool") return `→ ${event.summary}`;
  if (event.type === "paid") return `✓ paid $${runUsd(event.amountUsd)} on ${event.network}`;
  if (event.type === "declined") return `✗ declined ${event.ref}: ${event.reason}`;
  return undefined;
}

function fundComplete(result: Awaited<ReturnType<typeof fundSwarm>>): boolean {
  if (result.status === "waiting_for_owner" || result.status === "sent") return true;
  return (
    result.status === "resumed" && result.fund?.legs.every((leg) => leg.status === "sent") === true
  );
}

function parseAgents(value: string | undefined, usage: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new UsageError(`--agents must be a positive integer.\n${usage}`);
  }
  return Number(value);
}

function parseRoles(value: string | undefined, usage: string): string[] | undefined {
  if (value === undefined) return undefined;
  const roles = value.split(",").map((role) => role.trim());
  if (roles.length === 0 || roles.some((role) => !SWARM_ROLE_PATTERN.test(role))) {
    throw new UsageError(`--roles must be a comma-separated list of valid roles.\n${usage}`);
  }
  return roles;
}

function parseStrategy(value: string | undefined, usage: string): SwarmStrategy | undefined {
  if (value === undefined) return undefined;
  if (value !== "targets" && value !== "even" && value !== "weights") {
    throw new UsageError(`--strategy must be targets, even or weights.\n${usage}`);
  }
  return value;
}

function parseRunMode(value: string | undefined): SwarmRunMode {
  if (value === undefined || value === "lead") return "lead";
  if (value === "each") return "each";
  throw new UsageError(`--mode must be lead or each.\n${RUN_USAGE}`);
}

function parseNetwork(
  value: string | undefined,
  usage: string,
): typeof BASE_MAINNET_CAIP2 | typeof ARC_MAINNET_CAIP2 | undefined {
  if (value === undefined) return undefined;
  if (value === "base") return BASE_MAINNET_CAIP2;
  if (value === "arc") return ARC_MAINNET_CAIP2;
  throw new UsageError(`--network must be base or arc.\n${usage}`);
}

function parseTargets(
  value: string | undefined,
  usage: string,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const targets: Record<string, string> = {};
  for (const raw of value.split(",")) {
    const parts = raw.split("=");
    const role = parts[0]?.trim() ?? "";
    const amount = parts[1]?.trim() ?? "";
    if (
      parts.length !== 2 ||
      !SWARM_ROLE_PATTERN.test(role) ||
      !amount ||
      targets[role] !== undefined
    ) {
      throw new UsageError(`--targets must use unique role=usd pairs.\n${usage}`);
    }
    try {
      usdToAtomic(amount);
    } catch {
      throw new UsageError(`--targets must use unique role=usd pairs.\n${usage}`);
    }
    targets[role] = amount;
  }
  if (Object.keys(targets).length === 0) {
    throw new UsageError(`--targets must use unique role=usd pairs.\n${usage}`);
  }
  return targets;
}

function parseCaps(
  value: string | undefined,
  option: string,
  usage: string,
): { perCallUsd: string; perDayUsd: string } | undefined {
  if (value === undefined) return undefined;
  const parts = value.split("/");
  if (parts.length !== 2 || !parts[0]?.trim() || !parts[1]?.trim()) {
    throw new UsageError(`${option} must use <perCall>/<perDay>.\n${usage}`);
  }
  const perCallUsd = parts[0].trim();
  const perDayUsd = parts[1].trim();
  try {
    if (usdToAtomic(perCallUsd) > usdToAtomic(perDayUsd)) throw new Error("caps");
  } catch {
    throw new UsageError(
      `${option} must use valid USD amounts with per-call at most per-day.\n${usage}`,
    );
  }
  return { perCallUsd, perDayUsd };
}

function assertPositiveCents(value: string, argument: string, usage: string): void {
  if (!/^\d+(?:\.\d{1,2})?$/u.test(value)) {
    throw new UsageError(`${argument} must be a positive USDC amount in whole cents.\n${usage}`);
  }
  const [whole = "0", fraction = ""] = value.split(".");
  if (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0") <= 0n) {
    throw new UsageError(`${argument} must be a positive USDC amount in whole cents.\n${usage}`);
  }
}

async function referencedSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    if (signal === undefined) return;
    if (signal.aborted) finish();
    else signal.addEventListener("abort", finish, { once: true });
  });
}
