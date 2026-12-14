import { readFile } from "node:fs/promises";

import { describe, expect, expectTypeOf, it } from "vitest";

import { HELP, HELP_ALL, HELP_EXPERIMENTAL, runCli, type CliIo } from "./cli.js";

/**
 * The help texts are the CLI's public contract. A command that `runCli` accepts
 * but no help text lists is undiscoverable, and a command a help text promises
 * but never dispatches is a lie. These tests keep the three texts and the
 * dispatcher in step, in both directions, and keep each command in one place:
 * `vapi help`, `vapi help all` only, or `vapi help experimental`.
 */

/** Commands `runCli` answers before its switch, so they have no `case` label. */
const PRE_SWITCH_COMMANDS = ["version", "help"] as const;
const HIDDEN_ALIASES = ["init", "wallet"] as const;

/** The main list, as the product spec names it. */
const MAIN_COMMANDS = [
  "backup",
  "check",
  "claude",
  "code",
  "codex",
  "docs",
  "fund",
  "inspect",
  "login",
  "logout",
  "mcp",
  "pay",
  "receipts",
  "restore",
  "router",
  "search",
  "setup",
  "stake",
  "status",
  "task",
  "vault",
  "whoami",
] as const;
const EXPERIMENTAL_COMMANDS = ["accounts", "agent", "send", "swarm", "sweep"] as const;
const EXPERIMENTAL_ACCOUNT_SUBCOMMANDS = ["distribute"] as const;

/** An option no command defines, used to prove a command name is routed at all. */
const UNKNOWN_OPTION = "--vapi-alignment-probe";

const source = await readFile(new URL("./cli.ts", import.meta.url), "utf8");
const accountsSource = await readFile(
  new URL("./commands/wallet/accounts.ts", import.meta.url),
  "utf8",
);
const swarmSource = await readFile(
  new URL("./commands/experimental/swarm.ts", import.meta.url),
  "utf8",
);
const taskSource = await readFile(new URL("./commands/task/task.ts", import.meta.url), "utf8");

/**
 * The `case "…"` labels of one switch, told apart by indentation. Prettier
 * fixes the indentation of these files, so the depth is stable.
 */
function caseLabels(sourceText: string, indent: number): Set<string> {
  const pattern = new RegExp(`^ {${indent}}case "([a-z-]+)":$`, "gm");
  return new Set([...sourceText.matchAll(pattern)].map((match) => match[1]!));
}

type UsageLine = { line: string; command: string; subcommand?: string };

/** Every `vapi <command> …` usage line one help text lists. */
function usageLines(help: string): UsageLine[] {
  const lines = [...help.matchAll(/^ {2}(vapi ([a-z-]+)(?: ([a-z-]+))?.*)$/gm)];
  return lines.map((match) => ({
    line: match[1]!,
    command: match[2]!,
    ...(match[3] === undefined ? {} : { subcommand: match[3] }),
  }));
}

function commandsOf(help: string): Set<string> {
  return new Set(usageLines(help).map(({ command }) => command));
}

function subcommandsOf(help: string, command: string, bare: string): Set<string> {
  return new Set(
    usageLines(help)
      .filter((usage) => usage.command === command)
      .map(({ subcommand }) => subcommand ?? bare),
  );
}

const sorted = (values: Iterable<string>) => [...values].sort();

const mainCommands = commandsOf(HELP);
const allCommands = commandsOf(HELP_ALL);
const experimentalCommands = commandsOf(HELP_EXPERIMENTAL);
const helpCommands = new Set([...allCommands, ...experimentalCommands]);
const dispatched = new Set(
  [...caseLabels(source, 6), ...PRE_SWITCH_COMMANDS].filter(
    (command) => !(HIDDEN_ALIASES as readonly string[]).includes(command),
  ),
);

describe("the help texts and runCli list the same commands", () => {
  it("reads the dispatch switches it compares against", () => {
    expect(dispatched).toContain("setup");
    expect(dispatched).toContain("swarm");
    expect(caseLabels(accountsSource, 4)).toContain("distribute");
    expect(caseLabels(swarmSource, 4)).toContain("run");
    expect(taskSource).toContain("vapi task post");
  });

  it("lists the post cutoff in the CLI reference syntax", async () => {
    const reference = await readFile(new URL("../../../docs/cli.md", import.meta.url), "utf8");
    const syntax = reference
      .split("\n")
      .find((line) => line.startsWith("| `vapi task post`"))
      ?.split(/(?<!\\)\|/u)[2];
    expect(syntax).toContain("[--claims-close <duration\\|ISO>]");
  });

  it.each(["pool-allowlist", "pool-invites"])(
    "documents task %s in the CLI reference",
    async (verb) => {
      const reference = await readFile(new URL("../../../docs/cli.md", import.meta.url), "utf8");
      expect(reference).toContain(`| \`vapi task ${verb} <id>\``);
    },
  );

  it("advertises only supported vault networks and explains Solana discovery", () => {
    const setupLines = HELP_ALL.split("\n").filter((line) =>
      /^ {2}vapi (?:setup|import)\b/u.test(line),
    );
    expect(setupLines).toHaveLength(2);
    for (const line of setupLines) {
      expect(line).toContain("--networks <base,arc>");
      expect(line).not.toContain("solana");
    }
    for (const help of [HELP, HELP_ALL]) {
      expect(help).toContain("Solana listings remain searchable");
      expect(help).toContain("unsupported_network");
    }
  });

  it("dispatches every command a help text promises, and documents every dispatched command", () => {
    expect(sorted(helpCommands)).toEqual(sorted(dispatched));
  });

  it("lists only the main commands in vapi help, and points to the other two texts", () => {
    expect(sorted(mainCommands)).toEqual(sorted(MAIN_COMMANDS));
    expect(HELP).toContain("vapi help all");
    expect(HELP).toContain("vapi help experimental");
  });

  it("repeats every vapi help usage line in vapi help all", () => {
    const allLines = new Set(usageLines(HELP_ALL).map(({ line }) => line));
    for (const { line } of usageLines(HELP)) expect(allLines).toContain(line);
  });

  it("lists agent, swarm, send, sweep and accounts distribute only in vapi help experimental", () => {
    expect(sorted(experimentalCommands)).toEqual(sorted(EXPERIMENTAL_COMMANDS));
    expect(sorted(subcommandsOf(HELP_EXPERIMENTAL, "accounts", "list"))).toEqual(
      sorted(EXPERIMENTAL_ACCOUNT_SUBCOMMANDS),
    );
    for (const help of [HELP, HELP_ALL]) {
      const commands = commandsOf(help);
      for (const command of EXPERIMENTAL_COMMANDS.filter((name) => name !== "accounts")) {
        expect(commands).not.toContain(command);
      }
      for (const subcommand of EXPERIMENTAL_ACCOUNT_SUBCOMMANDS) {
        expect(subcommandsOf(help, "accounts", "list")).not.toContain(subcommand);
      }
    }
    expect(HELP_ALL).toContain("vapi help experimental");
  });

  it("places every dispatched command in exactly one help text", () => {
    const allOnly = [...allCommands].filter((command) => !mainCommands.has(command));
    const experimentalOnly = [...experimentalCommands].filter(
      (command) => !allCommands.has(command),
    );
    const placements = [...mainCommands, ...allOnly, ...experimentalOnly];
    expect(sorted(placements)).toEqual(sorted(dispatched));
    expect(new Set(placements).size).toBe(placements.length);
  });

  it("documents every accounts subcommand accountsCommand dispatches, across vapi help all and experimental", () => {
    const listed = [
      ...subcommandsOf(HELP_ALL, "accounts", "list"),
      ...subcommandsOf(HELP_EXPERIMENTAL, "accounts", "list"),
    ];
    expect(sorted(listed)).toEqual(sorted(caseLabels(accountsSource, 4)));
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("lists every task subcommand TASK_HELP lists, with the dashboard flags its parser accepts", () => {
    const taskHelpVerbs = new Set(
      [...taskSource.matchAll(/^ {2}vapi task ([a-z-]+)/gm)].map((match) => match[1]!),
    );
    const helpTaskVerbs = new Set(
      usageLines(HELP)
        .filter(({ command }) => command === "task")
        .map(({ subcommand }) => subcommand!),
    );
    expect(sorted(helpTaskVerbs)).toEqual(sorted(taskHelpVerbs));
    expect(HELP_ALL).toContain(
      "vapi dashboard [--account <name>] [--no-browser] [--no-link] [--json]",
    );
  });

  it("preserves the literal types of both public help texts", () => {
    expectTypeOf(HELP).not.toEqualTypeOf<string>();
    expectTypeOf(HELP_ALL).not.toEqualTypeOf<string>();
  });

  it("keeps the short submit and award forms only in top-level help", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) };
    expect(await runCli(["task", "--help", "--json"], io, { interactive: false, env: {} })).toBe(0);
    expect(stderr).toEqual([]);
    expect(stdout).toHaveLength(1);
    const taskLines = (help: string) =>
      usageLines(help)
        .filter(({ command }) => command === "task")
        .map(({ line }) => line);
    const detailed = taskLines(JSON.parse(stdout[0]!).help);
    expect(detailed.find((line) => line.startsWith("vapi task submit "))).toContain(
      "--action commit",
    );
    expect(detailed.find((line) => line.startsWith("vapi task award "))).toContain(
      "--action request-consent",
    );
    const compact = detailed.map((line) => {
      if (line.startsWith("vapi task submit "))
        return "vapi task submit <id> [--proof <https-url>...] [--file <path>...] [--duration <dur>] [--withdraw] [--proposal-id <id>] [--account <name>] [--json]";
      if (line.startsWith("vapi task award "))
        return "vapi task award <id> [<proposalId>|--worker <addr>|--winners a,b,c] [--account <name>] [--json]";
      return line;
    });
    expect(taskLines(HELP)).toEqual(compact);
    expect(taskLines(HELP_ALL)).toEqual(compact);
  });

  it("rejects extra arguments to task help without printing usage as a success", async () => {
    const stdout: string[] = [];
    const code = await runCli(
      ["task", "help", "extra", "--json"],
      { stdout: (line) => stdout.push(line), stderr: () => {} },
      { interactive: false, env: {} },
    );
    expect(code).toBe(1);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: false,
      error: { code: "usage_error", message: "Usage: vapi task --help." },
    });
  });

  it("documents every swarm subcommand swarmCommand dispatches", () => {
    expect(sorted(subcommandsOf(HELP_EXPERIMENTAL, "swarm", "status"))).toEqual(
      sorted(caseLabels(swarmSource, 4)),
    );
  });

  it("finds no command in any help text that runCli rejects as unknown", async () => {
    for (const command of helpCommands) {
      const errors: string[] = [];
      const io: CliIo = { stdout: () => {}, stderr: (message) => errors.push(message) };
      // The probe option is never valid, so a routed command fails on the
      // option while an unrouted one fails on its own name.
      await runCli([command, UNKNOWN_OPTION], io, { interactive: false, env: {} });
      expect(errors.join("\n")).not.toContain(`Unknown command ${JSON.stringify(command)}`);
    }
  });

  it("keeps the hidden aliases routed", async () => {
    for (const command of HIDDEN_ALIASES) {
      expect(helpCommands).not.toContain(command);
      const errors: string[] = [];
      const io: CliIo = { stdout: () => {}, stderr: (message) => errors.push(message) };
      await runCli([command, UNKNOWN_OPTION], io, { interactive: false, env: {} });
      expect(errors.join("\n")).not.toContain(`Unknown command ${JSON.stringify(command)}`);
    }
  });

  it("still reports a command nobody defined as unknown", async () => {
    const errors: string[] = [];
    const io: CliIo = { stdout: () => {}, stderr: (message) => errors.push(message) };

    const code = await runCli(["nonsense"], io, { interactive: false, env: {} });

    expect(code).toBe(2);
    expect(errors.join("\n")).toContain('Unknown command "nonsense"');
  });
});

describe("the CLI reference follows the help split", () => {
  it("lists every experimental command under its Experimental section and nowhere else", async () => {
    const reference = await readFile(new URL("../../../docs/cli.md", import.meta.url), "utf8");
    const [beforeExperimental, experimentalSection] = reference.split(/^## Experimental$/mu);
    expect(experimentalSection).toBeDefined();
    const rows = (text: string) =>
      [...text.matchAll(/^\| `vapi ([a-z-]+)(?: ([a-z-]+))?/gmu)].map((match) =>
        match[1] === "accounts" ? `accounts ${match[2] ?? ""}`.trim() : match[1]!,
      );
    const experimentalRows = new Set(rows(experimentalSection!));
    expect(sorted(experimentalRows)).toEqual(
      sorted(["accounts distribute", "agent", "send", "swarm", "sweep"]),
    );
    for (const row of rows(beforeExperimental!)) expect(experimentalRows).not.toContain(row);
    expect(reference).toContain("vapi help all");
    expect(reference).toContain("vapi help experimental");
  });
});
