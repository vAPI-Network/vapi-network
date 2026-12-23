import { join } from "node:path";

import { RouterClientError } from "@vapi-network/core/router-client";

import {
  DocsError,
  SpendCapExceededError,
  SwarmError,
  TransferError,
  X402Error,
  getVapiPaths,
  writeJsonAtomic,
} from "@vapi-network/core";
import { RuntimeError, VapiCallError } from "@vapi-network/mcp";

import {
  ACCOUNT_OPTION,
  UsageError,
  WALLET_OPTION,
  parseArguments,
  removeJsonFlag,
  requireNoArguments,
} from "./args.js";
import { getEnvironment, output, type CliDependencies, type CliIo } from "./cli-context.js";
import {
  HELP,
  HELP_ALL,
  HELP_EXPERIMENTAL,
  findSubcommandHelp,
  isHelpFlag,
  isTopLevelHelp,
} from "./command-help.js";
import {
  OriginClaimError,
  checkCommand,
  claimCommand,
  inspectCommand,
  payCommand,
  publishCommand,
  receiptsCommand,
  searchCommand,
  statsCommand,
} from "./commands/call/index.js";
import { claudeCommand, codeCommand, codexCommand } from "./commands/code/index.js";
import { docsCommand } from "./commands/docs/index.js";
import {
  agentCommand,
  redactDetachedRunText,
  resolveRuntime,
  sendCommand,
  swarmCommand,
} from "./commands/experimental/index.js";
import { balanceCommand, fundCommand, sweepCommand } from "./commands/fund/index.js";
import { authCommand, loginCommand, logoutCommand, whoamiCommand } from "./commands/login/index.js";
import { mcpCommand, mcpInstallCommand } from "./commands/mcp/index.js";
import { reportCommand } from "./commands/report/index.js";
import { routerCommand } from "./commands/router/index.js";
import { setupCommand } from "./commands/setup/index.js";
import { stakeCommand } from "./commands/stake/index.js";
import { dashboardCommand, statusCommand } from "./commands/status/index.js";
import { TaskCommandError, taskCommand } from "./commands/task/index.js";
import {
  accountsCommand,
  autoUploadBackup,
  backupCommand,
  exportKeyCommand,
  importCommand,
  lockCommand,
  passphraseCommand,
  restoreCommand,
  unlockCommand,
  vaultCommand,
  walletCommand,
} from "./commands/wallet/index.js";
import { fileExists } from "./platform.js";
import { CLI_VERSION } from "./version.js";

// Re-exported so `@vapi-network/cli/cli` (bin.ts forwards every export of this file) keeps the names it had
// before these helpers moved out. Import from the module directly inside this package.
export { UsageError, parseArguments, requiredPositional } from "./args.js";
export { HELP, HELP_ALL, HELP_EXPERIMENTAL } from "./command-help.js";
export {
  getEnvironment,
  getLinePrompt,
  getPrompts,
  isInteractive,
  isStdinInteractive,
  output,
  promptForLine,
  readConfig,
  type CliDependencies,
  type CliIo,
  type CliPrompts,
} from "./cli-context.js";
export { registryBaseUrl } from "./registry.js";
export {
  confirmWalletName,
  deviceVaultKey,
  getSecretStore,
  openWalletStore,
  recordAudit,
  requireSecretsAllowed,
  targetWallet,
  unlockTarget,
  type WalletTarget,
} from "./wallet-session.js";
export { fileExists, openInBrowser } from "./platform.js";
export { baseUsdcBalanceReader } from "./balance-reader.js";
export { verificationNotice, verificationTag } from "./commands/call/index.js";
export { redactDetachedRunValue } from "./commands/experimental/index.js";
export {
  CUSTODY_NOTICE,
  accountsCapsCommand as walletCapsCommand,
  showRecoveryPhrase,
  walletCreateCommand,
} from "./commands/wallet/index.js";

const HELP_TOPICS = { main: HELP, all: HELP_ALL, experimental: HELP_EXPERIMENTAL } as const;

type HelpTopic = keyof typeof HELP_TOPICS;

function helpTopic(argv: string[], command: string): HelpTopic {
  const [topic, ...rest] = argv;
  if (topic === undefined) return "main";
  if (topic !== "all" && topic !== "experimental") {
    throw new UsageError(
      `Unknown help topic ${JSON.stringify(topic)}. Run vapi help, vapi help all or vapi help experimental.`,
    );
  }
  requireNoArguments(rest, `${command} ${topic}`);
  return topic;
}

const processIo: CliIo = {
  stdout: (message) => process.stdout.write(`${message}\n`),
  stderr: (message) => process.stderr.write(`${message}\n`),
};
const WALLET_OPTION_DEPRECATION =
  "--wallet is now --account; --wallet keeps working for one release.";

/** Run one CLI invocation and return its process exit code. */
export async function runCli(
  argv = process.argv.slice(2),
  io: CliIo = processIo,
  dependencies: CliDependencies = {},
): Promise<number> {
  const firstArgument = argv.find((argument) => argument !== "--json");
  const codeLaunch = firstArgument === "claude" || firstArgument === "codex";
  let json = argv.includes("--json");
  const taskInvocation = argv.find((argument) => argument !== "--json") === "task";
  const helpRequest = findSubcommandHelp(argv);
  const resultFile = helpRequest === undefined ? runResultFile(argv) : undefined;
  const runIo =
    resultFile === undefined
      ? io
      : {
          stdout: (message: string) =>
            io.stdout(redactDetachedRunText(message, getEnvironment(dependencies))),
          stderr: (message: string) =>
            io.stderr(redactDetachedRunText(message, getEnvironment(dependencies))),
        };
  try {
    const parsedInvocation = removeJsonFlag(argv, codeLaunch);
    json = parsedInvocation.json;
    if (helpRequest !== undefined) {
      const [command, verb, ...rest] = parsedInvocation.args;
      if (command === "task" && verb === "help" && rest.some((arg) => !isHelpFlag(arg))) {
        throw new UsageError("Usage: vapi task --help.");
      }
      const { commandPath, help, lines } = helpRequest;
      if (lines.length === 0) throw unknownCommand(command);
      const name =
        commandPath.length === 1 && commandPath[0] === "task" ? "task help" : commandPath.join(" ");
      output(io, json, { command: name, commandPath, help, lines }, help);
      return 0;
    }

    const hasWalletOption = !codeLaunch && parsedInvocation.args.includes(WALLET_OPTION);
    const hasAccountOption = parsedInvocation.args.includes(ACCOUNT_OPTION);
    if (hasWalletOption && hasAccountOption) {
      throw new UsageError("--wallet and --account cannot be used together.");
    }
    if (hasWalletOption) io.stderr(WALLET_OPTION_DEPRECATION);
    const args = codeLaunch
      ? parsedInvocation.args
      : parsedInvocation.args.map((argument) =>
          argument === WALLET_OPTION ? ACCOUNT_OPTION : argument,
        );
    const command = args[0];

    if (command === "version" || command === "--version" || command === "-v") {
      requireNoArguments(args.slice(1), "version");
      output(io, json, { command: "version", version: CLI_VERSION }, CLI_VERSION);
      return 0;
    }

    if (command === undefined) {
      await statusCommand(args, json, io, dependencies);
      return 0;
    }

    if (isTopLevelHelp(command)) {
      const topic = helpTopic(args.slice(1), command);
      const help = HELP_TOPICS[topic];
      output(io, json, { command: "help", topic, help }, help);
      return 0;
    }

    let exitCode: number;
    switch (command) {
      case "status":
        await statusCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "init":
      case "setup":
        await setupCommand(args.slice(1), json, io, dependencies);
        if (command === "init") io.stderr("vapi init is now vapi setup.");
        exitCode = 0;
        break;
      case "wallet":
        await walletCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "fund":
        await fundCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "docs":
        await docsCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "accounts":
        exitCode = await accountsCommand(args.slice(1), json, io, dependencies);
        break;
      case "swarm":
        exitCode = await swarmCommand(args.slice(1), json, runIo, dependencies);
        break;
      case "send":
        exitCode = await sendCommand(args.slice(1), json, io, dependencies);
        break;
      case "search":
        await searchCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "inspect":
        await inspectCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "pay":
        await payCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "balance":
        await balanceCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "receipts":
        await receiptsCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "stats":
        await statsCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "sweep":
        await sweepCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "agent":
        exitCode = await agentCommand(args.slice(1), json, io, dependencies);
        break;
      case "dashboard":
        await dashboardCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "login":
        await loginCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "logout":
        await logoutCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "whoami":
        await whoamiCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "claude":
        exitCode = await claudeCommand(args.slice(1), json, io, dependencies);
        break;
      case "codex":
        exitCode = await codexCommand(args.slice(1), json, io, dependencies);
        break;
      case "code":
        exitCode = await codeCommand(args.slice(1), json, io, dependencies);
        break;
      case "router":
        await routerCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "stake":
        await stakeCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "task":
        exitCode = (await taskCommand(args.slice(1), json, io, dependencies)) ?? 0;
        break;
      case "export-key":
        await exportKeyCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "backup":
        await backupCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "restore":
        await restoreCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "import":
        await importCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "passphrase":
        await passphraseCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "vault":
        await vaultCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "unlock":
        io.stderr("vapi unlock is now vapi vault unlock; the old name works for one release.");
        if (await fileExists(join(getVapiPaths().directory, "vault.json"))) {
          parseArguments(args.slice(1), {
            valueOptions: new Set([WALLET_OPTION]),
            maximumPositionals: 0,
          });
          await vaultCommand(["unlock"], json, io, dependencies);
        } else {
          await unlockCommand(args.slice(1), json, io, dependencies);
        }
        exitCode = 0;
        break;
      case "lock":
        io.stderr("vapi lock is now vapi vault lock; the old name works for one release.");
        await lockCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "report":
        await reportCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "auth":
        await authCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "publish":
        exitCode = await publishCommand(args.slice(1), json, io, dependencies);
        break;
      case "claim":
        await claimCommand(args.slice(1), json, io, dependencies);
        exitCode = 0;
        break;
      case "check":
        exitCode = await checkCommand(args.slice(1), json, io, dependencies);
        break;
      case "mcp":
        if (args[1] === "install") {
          exitCode = await mcpInstallCommand(args.slice(2), json, io, dependencies);
        } else {
          await mcpCommand(args.slice(1), dependencies, resolveRuntime);
          exitCode = 0;
        }
        break;
      case "serve":
        outputStub(io, json);
        exitCode = 2;
        break;
      default:
        throw unknownCommand(command);
    }
    if ((exitCode === 0 || shouldAutoUploadAfterFailure(args)) && shouldAutoUploadBackup(args)) {
      await autoUploadBackup(io, dependencies);
    }
    return exitCode;
  } catch (error) {
    const code = error instanceof UsageError && !taskInvocation ? 2 : 1;
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message =
      resultFile === undefined
        ? rawMessage
        : redactDetachedRunText(rawMessage, getEnvironment(dependencies));
    if (resultFile !== undefined) {
      const errorCode = errorCodeOf(error);
      await writeJsonAtomic(
        resultFile,
        {
          v: 1,
          exitCode: code,
          error: { message, ...(errorCode === undefined ? {} : { code: errorCode }) },
        },
        { mode: 0o600 },
      ).catch(() => undefined);
    }
    if (json) {
      if (error instanceof SpendCapExceededError) {
        runIo.stdout(JSON.stringify({ error: error.toJSON(), exitCode: 1 }));
      } else if (taskInvocation) {
        const taskCode =
          error instanceof UsageError ? "usage_error" : (errorCodeOf(error) ?? "task_error");
        runIo.stdout(
          JSON.stringify({
            ok: false,
            ...(error instanceof TaskCommandError ? error.details : {}),
            error: {
              code: taskCode,
              message,
              ...(taskCode === "pool_not_indexed" ? { retryable: true } : {}),
            },
          }),
        );
      } else {
        runIo.stdout(
          JSON.stringify({
            error: message,
            exitCode: code,
            ...(error instanceof RuntimeError ||
            (error instanceof SwarmError && error.code === "swarm_workers_active")
              ? { code: error.code }
              : {}),
            ...(error instanceof RouterClientError && error.refill !== undefined
              ? { code: error.code, refill: error.toJSON().refill }
              : {}),
            ...(error instanceof VapiCallError ||
            (error instanceof X402Error && error.code === "insufficient_usdc")
              ? { code: error.code }
              : {}),
            ...(error instanceof DocsError ? { code: error.code } : {}),
            ...(error instanceof OriginClaimError && error.code !== ""
              ? { code: error.code, ...(error.file === undefined ? {} : { file: error.file }) }
              : {}),
            ...(error instanceof TransferError
              ? { code: error.code, moneyMoved: error.moneyMoved }
              : {}),
          }),
        );
      }
    } else {
      const errorCode =
        taskInvocation && error instanceof TaskCommandError && error.prefixCode
          ? errorCodeOf(error)
          : undefined;
      runIo.stderr(
        errorCode !== undefined && !message.startsWith(`${errorCode}: `)
          ? `${errorCode}: ${message}`
          : message,
      );
      if (
        taskInvocation &&
        error instanceof TaskCommandError &&
        error.details?.broadcast === true
      ) {
        const hash = error.details.transactionHash;
        if (typeof hash === "string" && /^0x[0-9a-f]{64}$/iu.test(hash))
          runIo.stderr(`Transaction: ${hash}`);
      }
      if (error instanceof RouterClientError && error.refill !== undefined) {
        const receipt = error.toJSON().refill!.receipt;
        runIo.stderr(`Receipt: ${receipt.id}`);
        if (receipt.transaction !== undefined) runIo.stderr(`Transaction: ${receipt.transaction}`);
      }
    }
    if (
      helpRequest === undefined &&
      shouldAutoUploadAfterFailure(argv.filter((argument) => argument !== "--json"))
    ) {
      await autoUploadBackup(io, dependencies);
    }
    return code;
  }
}

function unknownCommand(command: string | undefined): UsageError {
  return new UsageError(`Unknown command ${JSON.stringify(command)}. Run vapi help.`);
}

function runResultFile(argv: readonly string[]): string | undefined {
  if (!((argv[0] === "agent" && argv[1] === "run") || (argv[0] === "swarm" && argv[1] === "run"))) {
    return undefined;
  }
  const indexes = argv.flatMap((argument, index) => (argument === "--result-file" ? [index] : []));
  if (indexes.length !== 1) return undefined;
  const value = argv[indexes[0]! + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

export function shouldAutoUploadBackup(args: readonly string[]): boolean {
  const command = args[0];
  const subcommand = args[1];
  if (command === "swarm") {
    return ["create", "add", "fund", "rebalance", "remove", "dissolve"].includes(subcommand ?? "");
  }
  if (command === "accounts") {
    return ["add", "import", "rename", "use", "remove", "restore", "caps", "distribute"].includes(
      subcommand ?? "",
    );
  }
  if (command === "wallet") {
    return ["create", "add", "import", "rename", "use", "remove", "restore", "caps"].includes(
      subcommand ?? "",
    );
  }
  if (command === "agent") {
    return ["create", "pause", "resume", "revoke"].includes(subcommand ?? "");
  }
  if (command === "router") {
    return subcommand === "buy" && args.includes("--auto");
  }
  return ["setup", "init", "import", "login", "restore"].includes(command ?? "");
}

export function shouldAutoUploadAfterFailure(args: readonly string[]): boolean {
  if (args[0] === "swarm") {
    return ["create", "add", "fund", "rebalance", "remove", "dissolve"].includes(args[1] ?? "");
  }
  if (args[0] === "accounts") return args[1] === "add" || args[1] === "distribute";
  return args[0] === "wallet" && args[1] === "add";
}

function outputStub(io: CliIo, json: boolean): void {
  const message = "gateway daemon lands in 0.3";
  if (json) io.stdout(JSON.stringify({ error: message, exitCode: 2 }));
  else io.stderr(message);
}
