import { join } from "node:path";

import { RouterClientError } from "@vapi-network/core/router-client";

import {
  DocsError,
  SpendCapExceededError,
  SwarmError,
  TransferError,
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

const HELP_HEADING = "vAPI Network";

const MAIN_USAGE = `  vapi setup [--yes] [--no-link] [--import] [--networks <base,arc>] [--accounts <n>] [--no-cloud-backup] [--json]
  vapi restore [--accounts <n> | --from-owner [--owner <0x…>]] [--json]
  vapi login [--account <name>] [--label <name>] [--publish] [--no-browser] [--json]
  vapi logout [--account <name>] [--json]
  vapi whoami [--account <name>] [--json]
  vapi status [--json]
    Show account, wallet, vault and spend status. Bare \`vapi\` does the same.
  vapi fund [--amount <usd>] [--account <name>] [--json]
  vapi search [query] [--kind <kind>] [--network <caip2>] [--limit <n>] [--cursor <cursor>] [--include-unverified] [--include-outage] [--json]
  vapi inspect <id> [--endpoint <name>] [--json]
  vapi pay <id-or-url> [--method <method>] [--endpoint <name>] [--body <json>] [--content-type <type>] [--network <caip2>] [--expected-pay-to <address>] [--max <amount>] [--timeout <seconds>] [--account <name>] [--json]
  vapi pay --resume <receipt-id> [--json]
  vapi check <url> [--method <method>] [--json]
  vapi receipts [--limit <n>] [--account <name>] [--all-wallets] [--json]
  vapi receipts export --format <json|csv> [--range <24h|7d|30d>] [--account <name>] [--all-wallets]
  vapi router models [--account <name>] [--json]
  vapi router usage [--account <name>] [--json]
  vapi router chat --model <id> [--system <text>] [--max-tokens <n>] "<prompt>" [--account <name>] [--json]
  vapi router buy <1|5|20|50> [--account <name>] [--json]
  vapi router buy --auto <1|5|20|50> --below <usd> [--account <name>] [--json]
  vapi router buy --auto off [--account <name>] [--json]
  vapi router key [--rotate] [--account <name>] [--json]
  vapi router clear-pending [--confirm-unpaid|--confirm-settled] [--account <name>] [--json]
  vapi stake status [--account <name>] [--json]
  vapi stake open [--account <name>] [--no-browser] [--json]
  vapi task search [--type tasks|offers|all] [--open] [--min <usd>] [--tab trending|new|closing|paid] [--limit <n>] [--json]
  vapi task show <id> [--account <name>] [--json]
  vapi task pending [--account <name>] [--json]
  vapi task checkin <id> --status on-track|blocked|need-input [--note <text>] [--link <url>] [--account <name>] [--json]
  vapi task post --title <text> --brief <file|-> --deadline <duration|ISO> [--shape task|bounty|pool] [--amount <usd>] [--milestone "amount|acceptance|deadline"...] [--proof <preset>[:mustContain]...] [--checkin none|6h|24h|72h|7d] [--winners <n> --reward-per-winner <usd> --choice-window <sec>] [--reward-per-claim <usd> --budget <usd> --gate open|proven --verifier poster|vapi --open-check allowlist|invite|vapi-id] [--claims-close <duration|ISO>] [--fund] [--yes] [--no-wait] [--timeout 120s] [--intake proposals|submissions] [--max-awards <k>] [--webhook <https-url>] [--account <name>] [--json]
  vapi task profile [--name <text> --bio <file|-> --skill <text>...] [--language <name>...] [--location <text>] [--photo <path>|--remove-photo] [--account <name>] [--json]
  vapi task offer [<offerId>] [--title <text>] [--description <file|->] [--package <tier>:<usd>:<time>:<summary>...] [--category general-digital|software-api|research-data|design-content] [--skill <tag>...] [--pause|--resume] [--account <name>] [--json]
  vapi task hire <offerId> --package starter|standard|advanced --brief <file|-> [--title <text>] [--category general-digital|software-api|research-data|design-content] [--idempotency-key <uuid>] [--account <name>] [--json]
  vapi task propose <id> --price <usd> --duration <duration> --note <text> [--account <name>] [--json]
  vapi task submit <id> [--proof <https-url>...] [--file <path>...] [--duration <dur>] [--withdraw] [--proposal-id <id>] [--account <name>] [--json]
  vapi task milestone <id> --index N submit|approve|reject|finalize|close-rejected [--proof <https-url>...] [--file <path>...] [--proof-json <file>] [--note <text>] [--reason <text>] [--json]
  vapi task cancel <id> offer|remainder|expire|pool [--json]
  vapi task claim <id> --claimant <addr> [--claim <claimId>] [--no-wait] [--timeout 120s] [--json] | <id> [--proof <https-url>...] [--file <path>...] [--note <text>] [--proof-json <file>] [--invite-code <code>] [--account <name>] [--json]
  vapi task pool-claims <id> [--wait [--timeout <duration>]] [--download <dir>] [--account <name>] [--json]
  vapi task pool-claim-file <taskId> <claimId> <fileId> [--out <path>] [--force] [--account <name>] [--json]
  vapi task pool-allowlist <id> [--set <a,b,c> | --file <path|-> | --add <a,b> --remove <a,b> | --clear] [--account <name>] [--json]
  vapi task pool-invites <id> [--create <n> [--idempotency-key <uuid>]] [--account <name>] [--json]
  vapi task award <id> [<proposalId>|--worker <addr>|--winners a,b,c] [--account <name>] [--json]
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
  vapi task status <id> [--operation <uuid> --step <v2-step> --recover|--abandon] [--account <name>] [--json]
  vapi backup [--account <name>] [--cloud [off]] [--json]
  vapi vault protect [--json]
  vapi vault unprotect [--json]
  vapi vault lock [--json]
  vapi vault unlock [--json]
  vapi vault status [--json]
  vapi docs "<question>" [--json]
  vapi docs search "<query>" [--json]
  vapi docs read <url-or-path> [--json]
  vapi claude [--vapi|--own] [--model <m>] [--use-balance] [--account <name>] [<claude args>...]
  vapi codex [--vapi|--own] [--model <id>] [--use-balance] [--account <name>] [<codex args>...]
  vapi code install [--yes] [--no-alias] [--account <name>] [--json]
  vapi code uninstall [--json]
  vapi mcp [--account <name>] [--json]
  vapi mcp install <claude-code|claude-desktop|cursor|codex> [--home <dir>] [--registry <url>] [--no-link] [--json]`;

const MORE_USAGE = `  vapi accounts [--all] [--json]
  vapi accounts add <name> [--label <text>] [--no-link] [--json]
  vapi accounts import <name> [--keystore <path> | --key-file <path>] [--label <text>] [--json]
  vapi accounts rename <old> <new> [--json]
  vapi accounts use <name> [--json]
  vapi accounts remove <name> [--force] [--json]
  vapi accounts restore <name> [--json]
  vapi accounts caps <name> [--per-call <usd>] [--per-day <usd>] [--ceiling <usd|off>] [--max-per-task <usd>] [--approve-above <usd>] [--yes] [--json]
  vapi balance [--account <name>] [--json]
  vapi stats [--range <24h|7d|30d>] [--account <name>] [--all-wallets] [--json]
  vapi dashboard [--account <name>] [--no-browser] [--no-link] [--json]
  vapi export-key [--network <caip2>] [--account <name>] [--json]
  vapi import (--phrase | --key) [--account <name>] [--networks <base,arc>] [--replace] [--force] [--json]
  vapi passphrase [--account <name>] [--json]
  vapi unlock [--account <name>] [--json]
  vapi lock [--account <name> | --all] [--json]
  vapi report "<what happened>" [--include-addresses] [--send] [--json]
  vapi auth set-key [--json]
  vapi auth status [--json]
  vapi auth clear [--json]
  vapi publish <url> [--method <method>] [--mode <origin|endpoint|openapi>] [--name <text>] [--description <text>] [--category <ai|data|crypto|compute|search>] [--select <names>] [--account <name>] [--yes] [--resume] [--json]
  vapi publish activate <slug> [--json]
  vapi publish verify-request <slug> [--json]
  vapi publish revise <slug> [--json]
  vapi publish list [--json]
  vapi claim <origin> [--well-known] [--account <name>] [--json]
  vapi serve [--json]
  vapi version [--json]
  vapi help [all|experimental] [--json]`;

const EXPERIMENTAL_USAGE = `  vapi accounts distribute <amount> --from <account> [--to <a,b,c>] [--network base|arc] [--json]
  vapi accounts distribute --resume <id> [--replace-expired-restored] [--bind-legacy-addresses] [--json]
  vapi accounts distribute --cancel <id> [--replace-expired-restored] [--json]
  vapi swarm create <name> [--agents <n>|--roles <a,b,c>] [--fund <usd> --from <account>] [--strategy <targets|even|weights>] [--targets <role=usd,...>] [--caps <perCall>/<perDay>] [--treasury-caps <perCall>/<perDay>] [--network <base|arc>] [--model <id>] [--no-wait] [--json]
  vapi swarm add <name> <role> [--json]
  vapi swarm remove <name> <member> [--json]
  vapi swarm fund <name> <usd> [--from <account>] [--json]
  vapi swarm rebalance <name> [--targets <role=usd,...>] [--json]
  vapi swarm status <name> [--json]
  vapi swarm dissolve <name> [--json]
  vapi swarm run <name> "<task>" [--mode lead|each] [--lead <member>] [--budget <usd>] [--draw <usd>] [--detach] [--runtime local] [--result-file <path>] [--json]
  vapi swarm runs <name> [--json]
  vapi swarm stop <name> [<runId>|--all] [--confirm-worker-stopped] [--json]
  vapi send <amount> --from <account> --to <account|owner|0x…> [--network base|arc] [--resume <nonce>] [--json]
  vapi sweep [<address>] [--asset usdc|eth] [--network <caip2>] [--account <name>] [--json]
    --asset eth moves the wallet's ETH on Base minus the network fee.
  vapi agent create <name> --model <id> --instructions <file> [--call-budget <usd>] [--max-per-call <usd>] [--router-budget <usd>] [--approve-above <usd>] [--max-per-task <usd>] [--auto-release-below <usd>] [--include-unverified] [--max-steps <n>] [--yes] [--json]
  vapi agent run <name> "<task>" [--budget <usd>] [--detach] [--runtime local] [--result-file <path>] [--json]
  vapi agent list [--json]
  vapi agent show <name> [--json]
  vapi agent pause <name> [--json]
  vapi agent resume <name> [--json]
  vapi agent revoke <name> [--json]`;

const MAIN_NOTES = `\`vapi setup\` offers to link your wallet to your vAPI account. Use \`--no-link\` for a local wallet. With \`--json\` or without a terminal, setup prompts for nothing. It links only with \`--yes\` and without \`--no-link\`.

Every command that touches a wallet takes \`--account <name>\`, falls back to \`VAPI_WALLET\`, then to the default account set by \`vapi accounts use\`, and names the wallet it used on its first line.

\`vapi search\` answers with vAPI-verified listings plus the mirrored external catalogs. \`--include-unverified\` also returns self-listed APIs that passed vAPI's automated x402 probe but were never reviewed; every result is tagged \`[verified]\`, \`[requested]\`, \`[unverified]\` or \`[external]\`.

Solana listings remain searchable; inspect and pay return \`unsupported_network\`. Solana keys are not part of the device vault yet.

\`vapi docs\` asks the public vAPI documentation assistant; \`vapi docs search\` searches documentation excerpts and \`vapi docs read\` reads one Markdown page. They need no account, wallet or payment.

\`vapi task --help\` lists task options and availability. Task exit codes: 0 ok, 1 error or invalid usage, 2 policy refusal, 3 approval needed in non-interactive mode. Tasks V2 is live on Base mainnet. Posting moves money only with --fund; task and daily caps apply before signing.

If post --fund creates a task and funding fails, follow next.command. For "not_started", use vapi task fund <id>. For "unknown", check vapi task show <id> first. Fund the existing task only if it is unfunded. Do not post again.

\`vapi check <url>\` grades an x402 API's 402 without paying: status, transport, declared version and its required fields, the exact scheme, canonical USDC, payTo, maxTimeoutSeconds, advertised extensions, and the origin's /.well-known/x402. It looks for OpenAPI beside the checked path, at /openapi.json, then through same-origin service-desc links in /.well-known/api-catalog. No wallet, no payment, no registry call. It exits 1 when a rule fails. A 402 that answers with Stripe/Tempo's MPP challenge (WWW-Authenticate: Payment) is recognised and reported as transport mpp; vapi pay cannot pay it.

\`vapi pay --resume <receipt-id>\` answers the one question a lost response leaves: did that payment settle? It reads the signed authorization's state on-chain — settled, expired, or still pending — and never pays.

\`vapi fund\` opens the funding page: card via Coinbase (needs a Coinbase account; US guest checkout), send from MetaMask/Coinbase Wallet/WalletConnect, or bridge from another chain.

\`vapi vault protect\` adds a password to the device vault. \`vapi vault unlock\` opens it on this device for 8 hours; for unattended use, set \`VAPI_VAULT_PASSWORD\`. \`vapi unlock\` and \`vapi lock\` remain aliases for one release.

\`vapi backup\` and \`vapi export-key\` print a secret, so they run only on a real terminal, never for an agent, and ask you to type the wallet name first. \`vapi backup --cloud\` keeps an encrypted vault copy that only the owner can approve for recovery. \`vapi restore\` rebuilds the vault from the phrase and re-derives accounts until five consecutive addresses have no Base USDC, and reports the number scanned. Use \`--accounts <n>\` with restore or setup to recover a fixed count without querying balances. Set \`VAPI_NO_SECRETS=1\` to switch exports off entirely. Every export and every wallet change is logged to ~/.vapi/audit.log.`;

const MORE_NOTES = `\`vapi publish <url>\` lists an API you own. vAPI probes the URL — an origin, one endpoint, or an OpenAPI document — you choose which endpoints to list, and your wallet signs one line naming where the payouts go. Listing is permissionless: a listing that passed the probe goes live with \`vapi publish activate <slug>\`, and \`vapi publish verify-request <slug>\` asks for the review that puts it in the default search. Use \`vapi publish revise <slug>\` to return a rejected listing to draft. Set each endpoint's x402 payTo to the payout wallet you signed with before activation. vAPI Call takes no fee. Providers are paid directly. A catalog of more than 20 endpoints is listed as several listings of up to 20, with one result line per endpoint; \`--resume\` skips every endpoint this key already lists.

\`vapi claim <origin>\` takes ownership of the listings vAPI indexed from your API. The wallet their payments go to signs one line, \`Claim the vAPI Call listings served from <origin>\`; the listings stay paid directly to that wallet, and \`vapi publish list\` shows them. When the payee is a payment processor's address, \`vapi claim <origin> --well-known\` proves control of the origin instead: serve \`{ "version": 1, "account": "<your vAPI account's wallet address>" }\` at \`https://<origin>/.well-known/vapi.json\`. Nothing is signed. vAPI re-reads the file about once a day and releases the listings after three failed days.

\`vapi auth set-key\` types the registry API key once, on a terminal, into the same OS secret store as the passphrase. A key is a secret: it is never an argument, \`VAPI_API_KEY\` is the route for CI, and no agent or MCP tool can reach it.`;

const CLOSING_NOTE = `With no command, vapi shows the status screen; vapi help prints this text. The MCP server starts only with \`vapi mcp\`; \`vapi mcp install claude-code\` runs Claude Code's installer, while the other install targets write the client's MCP config.`;

const HELP_TOPIC_LINES = `More commands: vapi help all
Experimental commands: vapi help experimental`;

export const HELP = `${HELP_HEADING}

Usage:
${MAIN_USAGE}

${HELP_TOPIC_LINES}

${MAIN_NOTES}

${CLOSING_NOTE}`;

export const HELP_ALL = `${HELP_HEADING}: all commands

Usage:
${MAIN_USAGE}
${MORE_USAGE}

Experimental commands: vapi help experimental

${MAIN_NOTES}

${MORE_NOTES}

${CLOSING_NOTE}`;

export const HELP_EXPERIMENTAL = `${HELP_HEADING}: experimental commands

These commands keep working; vapi help and vapi help all leave them out.

Usage:
${EXPERIMENTAL_USAGE}`;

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
  const resultFile = runResultFile(argv);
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

    if (command === "help" || command === "--help" || command === "-h") {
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
        throw new UsageError(`Unknown command ${JSON.stringify(command)}. Run vapi help.`);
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
            ...(error instanceof VapiCallError ? { code: error.code } : {}),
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
    if (shouldAutoUploadAfterFailure(argv.filter((argument) => argument !== "--json"))) {
      await autoUploadBackup(io, dependencies);
    }
    return code;
  }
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
