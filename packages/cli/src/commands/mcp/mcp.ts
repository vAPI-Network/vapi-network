import { getVapiPaths, loadConfig } from "@vapi-network/core";
import { startStdioServer, type Runtime, type RuntimeKind } from "@vapi-network/mcp";

import { WALLET_OPTION, parseArguments } from "../../args.js";
import { getEnvironment, type CliDependencies } from "../../cli-context.js";
import {
  getSecretStore,
  openWalletStore,
  targetWallet,
  unlockTarget,
} from "../../wallet-session.js";

export async function mcpCommand(
  argv: string[],
  dependencies: CliDependencies,
  resolveRuntime: (kind: RuntimeKind, home: string, dependencies: CliDependencies) => Runtime,
): Promise<void> {
  const parsed = parseArguments(argv, {
    valueOptions: new Set([WALLET_OPTION]),
    maximumPositionals: 0,
  });
  const paths = getVapiPaths();
  const store = await openWalletStore(dependencies);
  const config = await loadConfig(paths.config);
  if (store.names().length === 0) {
    await startStdioServer({
      config,
      env: getEnvironment(dependencies),
      ...(dependencies.fetchImpl === undefined ? {} : { fetchImpl: dependencies.fetchImpl }),
    });
    return;
  }
  // Resolving the wallet prints nothing: an MCP server owns stdout.
  const target = await targetWallet(parsed, dependencies);
  // Read the passphrase and unlock before connecting stdio, so a prompt can
  // never corrupt MCP frames and a wrong passphrase fails now rather than at
  // the first payment. The server keeps it as the last resort for whichever
  // wallet a tool call names, behind VAPI_KEYSTORE_PASSWORD and the entries
  // vapi unlock left in the OS secret store.
  const { account, passphrase } = await unlockTarget(target, dependencies);
  await startStdioServer({
    account,
    config,
    store: target.store,
    wallet: target.name,
    env: getEnvironment(dependencies),
    passphrase: () => passphrase,
    secretStore: getSecretStore(dependencies),
    ledgerPath: paths.ledger,
    receiptsPath: paths.receipts,
    searchesPath: paths.searches,
    runtime: resolveRuntime("local", paths.directory, dependencies),
    runtimeForStop: (kind) => resolveRuntime(kind, paths.directory, dependencies),
  });
}
