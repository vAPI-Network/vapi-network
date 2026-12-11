import { activeAgentMarker } from "@vapi-network/core";
import { STAKE_URL, stakeStatus } from "@vapi-network/core/router-client";

import { UsageError, WALLET_OPTION, parseArguments } from "../../args.js";
import { getEnvironment, type CliDependencies, type CliIo } from "../../cli-context.js";
import { openInBrowser } from "../../platform.js";
import { withRouterError } from "../../require-link.js";
import { routerDeps } from "../router/index.js";
import { targetWallet } from "../../wallet-session.js";

export async function stakeCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const subcommand = argv[0];
  switch (subcommand) {
    case "status":
      await statusCommand(argv.slice(1), json, io, dependencies);
      return;
    case "open":
      await openCommand(argv.slice(1), json, io, dependencies);
      return;
    default:
      throw new UsageError("Usage: vapi stake <status|open>.");
  }
}

async function statusCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set([WALLET_OPTION]),
    maximumPositionals: 0,
  });
  const target = await targetWallet(parsed, dependencies);
  const result = await withRouterError(
    async () =>
      stakeStatus(await routerDeps(target, dependencies), dependencies.router?.ownerStake),
    { preserveRefill: false },
  );
  if (json) {
    io.stdout(JSON.stringify(result));
    return;
  }
  io.stdout(
    `Owner ${result.owner}  Stake ${result.stakeFormatted} vAPI  Compute today $${result.computeTodayUsd.toFixed(
      2,
    )}`,
  );
  io.stdout(`Stake or unstake at ${STAKE_URL}`);
}

async function openCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set([WALLET_OPTION]),
    booleanOptions: new Set(["--no-browser"]),
    maximumPositionals: 0,
  });
  await targetWallet(parsed, dependencies);
  if (
    !parsed.has("--no-browser") &&
    (dependencies.interactive ?? Boolean(process.stdout.isTTY)) &&
    activeAgentMarker(getEnvironment(dependencies)) === undefined
  ) {
    (dependencies.openUrl ?? openInBrowser)(STAKE_URL);
  }
  io.stdout(json ? JSON.stringify({ url: STAKE_URL }) : STAKE_URL);
}
