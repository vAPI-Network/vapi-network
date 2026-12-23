import { ACCOUNT_OPTION, WALLET_OPTION } from "./args.js";
import { MAIN_TASK_USAGE } from "./commands/task/index.js";
import { TASK_HELP } from "./commands/task/task.js";

const HELP_HEADING = "vAPI Network";

const MAIN_USAGE =
  `  vapi setup [--yes] [--no-link] [--import] [--networks <base,arc>] [--accounts <n>] [--no-cloud-backup] [--json]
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
${MAIN_TASK_USAGE}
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
  vapi mcp install <claude-code|claude-desktop|cursor|codex> [--home <dir>] [--registry <url>] [--no-link] [--json]` as const;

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
    --send sends the report privately to vAPI, and the GitHub link opens a public issue with the message in its title.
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

${CLOSING_NOTE}` as const;

export const HELP_ALL = `${HELP_HEADING}: all commands

Usage:
${MAIN_USAGE}
${MORE_USAGE}

Experimental commands: vapi help experimental

${MAIN_NOTES}

${MORE_NOTES}

${CLOSING_NOTE}` as const;

export const HELP_EXPERIMENTAL = `${HELP_HEADING}: experimental commands

These commands keep working; vapi help and vapi help all leave them out.

Usage:
${EXPERIMENTAL_USAGE}`;

type UsageEntry = { line: string; verb: string | undefined; descriptions: string[] };

const usageByCommand = new Map<string, UsageEntry[]>();
for (const table of [TASK_HELP, MAIN_USAGE, MORE_USAGE, EXPERIMENTAL_USAGE]) {
  let entry: UsageEntry | undefined;
  for (const line of table.split("\n")) {
    if (entry !== undefined && line.startsWith("    ")) {
      entry.descriptions.push(line);
      continue;
    }
    const match = /^ {2}vapi ([a-z][a-z-]*)(?: ([a-z][a-z-]*)(?= |$))?/u.exec(line);
    if (!match) {
      entry = undefined;
      continue;
    }
    const [, command, verb] = match;
    entry = { line, verb, descriptions: [] };
    const entries = usageByCommand.get(command!) ?? [];
    entries.push(entry);
    usageByCommand.set(command!, entries);
  }
}

function canonicalPath(
  command: string,
  verb: string | undefined,
): readonly [string, string | undefined] {
  switch (command) {
    case "init":
      return ["setup", verb];
    case "wallet":
      return ["accounts", verb === "create" ? "add" : verb];
    case "unlock":
    case "lock":
      return ["vault", command];
    case "-v":
    case "--version":
      return ["version", verb];
    default:
      return [command, verb];
  }
}

function valueOptionsFor(
  command: string,
  verb: string | undefined,
  entries: UsageEntry[],
): Set<string> {
  const options = new Set<string>();
  for (const { line } of entries) {
    // A value starts with a placeholder, a quote, or a literal such as 7d or lead|each.
    for (const match of line.matchAll(/(--[a-z][a-z-]*) +(?=[<"a-z0-9])/giu)) {
      options.add(match[1]!);
    }
  }
  // Compatibility options accepted by the parsers but absent from the usage tables.
  if (command === "accounts" && verb?.startsWith("--")) {
    options.add("--enable");
    options.add(ACCOUNT_OPTION);
  }
  if (command === "pay") options.add("--max-price-usd");
  if (command === "task" && verb !== undefined) options.add(ACCOUNT_OPTION);
  if (command === "task" && verb === "milestone") options.add("--files");
  if (options.has(ACCOUNT_OPTION) && command !== "claude" && command !== "codex") {
    options.add(WALLET_OPTION);
  }
  return options;
}

export function isHelpFlag(argument: string | undefined): boolean {
  return argument === "--help" || argument === "-h";
}

export function isTopLevelHelp(command: string | undefined): command is "help" | "--help" | "-h" {
  return command === "help" || isHelpFlag(command);
}

/**
 * `vapi claude` and `vapi codex` forward every argument they do not own, so a help flag after
 * the tool's first argument belongs to the tool. Returns the leading arguments the launcher owns.
 */
function launcherArguments(
  args: readonly string[],
  entries: UsageEntry[],
  valueOptions: Set<string>,
): readonly string[] {
  const own = new Set(
    entries.flatMap(({ line }) => [...line.matchAll(/--[a-z][a-z-]*/gu)].map(([option]) => option)),
  );
  let end = 0;
  while (end < args.length) {
    const argument = args[end]!;
    if (isHelpFlag(argument)) end += 1;
    else if (own.has(argument)) end += valueOptions.has(argument) ? 2 : 1;
    else break;
  }
  return args.slice(0, end);
}

/** Recognize help before dispatch. Tokens after `--` and in option value slots are data. */
export function findSubcommandHelp(
  argv: readonly string[],
): { commandPath: string[]; help: string; lines: string[] } | undefined {
  const separator = argv.indexOf("--");
  const [command, ...args] = (separator === -1 ? argv : argv.slice(0, separator)).filter(
    (argument) => argument !== "--json",
  );
  if (command === undefined || isHelpFlag(command)) return undefined;
  const legacyTaskHelp = command === "task" && args[0] === "help";
  if (!legacyTaskHelp && !args.some(isHelpFlag)) return undefined;

  const [canonical, verb] = canonicalPath(command, args[0]);
  const entries = usageByCommand.get(canonical) ?? [];
  const matches = verb === undefined ? [] : entries.filter((entry) => entry.verb === verb);
  const aliasEntries =
    command === "unlock" || command === "lock" ? (usageByCommand.get(command) ?? []) : [];
  const valueOptions = valueOptionsFor(
    canonical,
    verb,
    matches.length > 0 ? [...matches, ...aliasEntries] : entries.filter((entry) => !entry.verb),
  );
  const scanned =
    canonical === "claude" || canonical === "codex"
      ? launcherArguments(args, entries, valueOptions)
      : args;
  if (
    !legacyTaskHelp &&
    !scanned.some((arg, index) => isHelpFlag(arg) && !valueOptions.has(scanned[index - 1]!))
  ) {
    return undefined;
  }

  const commandPath = matches.length > 0 ? [canonical, verb!] : [canonical];
  if (canonical === "task" && matches.length === 0) {
    return { commandPath, help: TASK_HELP, lines: TASK_HELP.split("\n") };
  }
  const lines = [
    ...new Set(
      [...(matches.length > 0 ? matches : entries), ...aliasEntries].flatMap(
        ({ line, descriptions }) => [line, ...descriptions],
      ),
    ),
  ];
  return { commandPath, help: lines.join("\n"), lines };
}
