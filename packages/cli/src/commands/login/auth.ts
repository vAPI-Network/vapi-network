import { KeystoreError, getVapiPaths, type WalletName } from "@vapi-network/core";
// The registry key lives behind its own entry point, like `@vapi-network/core/secrets`:
// no agent and no MCP tool may reach a provider credential.
import {
  API_KEY_ENV,
  apiKeyStatus,
  clearApiKey,
  describeApiKeySource,
  storeApiKey,
} from "@vapi-network/core/api-key";

import { UsageError, requireNoArguments } from "../../args.js";
import {
  getEnvironment,
  getPrompts,
  output,
  readConfig,
  type CliDependencies,
  type CliIo,
} from "../../cli-context.js";
import { noApiKeyMessage, registryBaseUrl } from "../../registry.js";
import {
  getSecretStore,
  openWalletStore,
  recordAudit,
  requireSecretsAllowed,
} from "../../wallet-session.js";

const AUTH_USAGE = "Usage: vapi auth set-key|status|clear";

/**
 * The registry key a provider publishes with — the only credential this client
 * holds. It is handled like every other secret here: typed by a person on a
 * terminal, kept in the OS secret store when the machine has one, and never an
 * argument. Nothing in `vapi auth` ever prints the key itself.
 *
 * Written as an if-chain so the command's three credential operations stay
 * visibly separate from the top-level dispatcher.
 */
export async function authCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  const subcommand = argv[0];
  const rest = argv.slice(1);
  if (subcommand === "set-key") {
    await authSetKeyCommand(rest, json, io, dependencies);
    return;
  }
  if (subcommand === "status") {
    await authStatusCommand(rest, json, io, dependencies);
    return;
  }
  if (subcommand === "clear") {
    await authClearCommand(rest, json, io, dependencies);
    return;
  }
  if (subcommand === undefined) throw new UsageError(AUTH_USAGE);
  throw new UsageError(`Unknown auth subcommand ${JSON.stringify(subcommand)}. ${AUTH_USAGE}`);
}

const API_KEY_IN_ARGV =
  "vapi auth set-key reads the key from a prompt. Never pass an API key as an argument: it would stay in the shell history and be visible to every process on the machine.";

const API_KEY_NEEDS_TERMINAL = `Type the API key yourself in a terminal; an agent must never be handed one. In CI, set ${API_KEY_ENV} instead.`;

/** Takes the key on a prompt and hands it to the OS secret store, or to config.json. */
async function authSetKeyCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  if (argv.length > 0) throw new UsageError(API_KEY_IN_ARGV);
  await requireSecretsAllowed(dependencies, "auth.key.set", undefined, {
    refusal: API_KEY_NEEDS_TERMINAL,
  });
  const key = await getPrompts(dependencies).secret("vAPI API key: ");
  const stored = await storeApiKey(key, {
    store: getSecretStore(dependencies),
    configPath: getVapiPaths().config,
  });
  await recordAudit(dependencies, "auth.key.set", { detail: stored.source });
  const message = `The vAPI API key ${stored.masked} is stored in ${stored.location}.`;
  output(
    io,
    json,
    { stored: true, source: stored.source, location: stored.location, key: stored.masked, message },
    [message, "List an API with vapi publish <url>; remove the key with vapi auth clear."].join(
      "\n",
    ),
  );
}

/** Whether this machine has a key, and where it comes from. Never the key itself. */
async function authStatusCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  requireNoArguments(argv, "auth status");
  const paths = getVapiPaths();
  const status = await apiKeyStatus({
    store: getSecretStore(dependencies),
    configPath: paths.config,
  });
  const agentLink = await selectedAgentLink(dependencies);
  const linkLine =
    agentLink === undefined
      ? undefined
      : `Agent link: ${agentLink.label} linked to ${agentLink.owner} (${agentLink.scopes.join(" ")})`;
  if (!status.present) {
    const message = noApiKeyMessage(registryBaseUrl(await readConfig(paths.config, io)));
    output(
      io,
      json,
      {
        present: false,
        message,
        ...(agentLink === undefined ? {} : { agentLink }),
      },
      [message, ...(linkLine === undefined ? [] : [linkLine])].join("\n"),
    );
    return;
  }
  const message = `The vAPI API key ${status.masked} is read from ${status.location}.`;
  output(
    io,
    json,
    {
      present: true,
      source: status.source,
      location: status.location,
      key: status.masked,
      message,
      ...(agentLink === undefined ? {} : { agentLink }),
    },
    [message, ...(linkLine === undefined ? [] : [linkLine])].join("\n"),
  );
}

async function selectedAgentLink(dependencies: CliDependencies): Promise<
  | {
      wallet: WalletName;
      label: string;
      owner: `0x${string}`;
      scopes: string[];
    }
  | undefined
> {
  const store = await openWalletStore(dependencies);
  let resolved: ReturnType<typeof store.resolve>;
  try {
    resolved = store.resolve({ env: getEnvironment(dependencies) });
  } catch (error) {
    if (error instanceof KeystoreError) return undefined;
    throw error;
  }
  const link = resolved.entry.link;
  return link === undefined
    ? undefined
    : {
        wallet: resolved.name,
        label: link.label,
        owner: link.owner,
        scopes: link.scopes,
      };
}

/** Removes the key from everywhere this client put it. */
async function authClearCommand(
  argv: string[],
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
): Promise<void> {
  requireNoArguments(argv, "auth clear");
  const store = getSecretStore(dependencies);
  const result = await clearApiKey({ store, configPath: getVapiPaths().config });
  if (result.cleared.length > 0) {
    await recordAudit(dependencies, "auth.key.clear", { detail: result.cleared.join(", ") });
  }
  const message =
    result.cleared.length === 0
      ? "No vAPI API key was stored on this machine."
      : `Removed the vAPI API key from ${result.cleared
          .map((source) => describeApiKeySource(source, store))
          .join(" and ")}.`;
  output(
    io,
    json,
    { cleared: result.cleared, envStillSet: result.envStillSet, message },
    [
      message,
      ...(result.envStillSet
        ? [`${API_KEY_ENV} is still set in this environment; unset it to finish signing out.`]
        : []),
    ].join("\n"),
  );
}
