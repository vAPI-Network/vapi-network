import { readFile } from "node:fs/promises";

import {
  createPoolInvitesTask,
  editPoolAllowlistTask,
  poolAllowlistTask,
  poolInvitesTask,
  replacePoolAllowlistTask,
  terminalText,
} from "@vapi-network/core/tasks";

import { UsageError, type parseArguments } from "../../args.js";
import type { CliDependencies, CliIo } from "../../cli-context.js";
import {
  mapTaskError,
  signedIn,
  TaskCommandError,
  taskContext,
  taskId,
  taskOutput,
} from "./task-context.js";

export const TASK_POOL_ACCESS_OPTIONS = {
  "pool-allowlist": ["--set", "--file", "--add", "--remove"],
  "pool-invites": ["--create", "--idempotency-key"],
} as const;

async function readAddresses(path: string, readStdin: () => Promise<string>): Promise<string[]> {
  try {
    const text = path === "-" ? await readStdin() : await readFile(path, "utf8");
    return text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    throw new UsageError(`Could not read the allowlist from ${JSON.stringify(path)}.`);
  }
}

export async function taskPoolAccessCommand(
  verb: keyof typeof TASK_POOL_ACCESS_OPTIONS,
  parsed: ReturnType<typeof parseArguments>,
  json: boolean,
  io: CliIo,
  dependencies: CliDependencies,
  readProcessStdin: () => Promise<string>,
): Promise<void> {
  const id = taskId(parsed.positionals[0]);
  if (verb === "pool-allowlist") {
    const set = parsed.one("--set");
    const file = parsed.one("--file");
    const add = parsed.one("--add")?.split(",");
    const remove = parsed.one("--remove")?.split(",");
    const edits = add !== undefined || remove !== undefined;
    const replace = set !== undefined || file !== undefined;
    const clear = parsed.has("--clear");
    if (clear && (edits || replace))
      throw new UsageError("--clear cannot be combined with --set, --file, --add or --remove.");
    if ((set !== undefined && file !== undefined) || (edits && replace))
      throw new UsageError("Use --set, --file or --add/--remove. These modes cannot be combined.");

    const addresses = clear
      ? []
      : file === undefined
        ? set?.split(",")
        : await readAddresses(file, dependencies.readStdin ?? readProcessStdin);
    if (!clear && addresses?.every((address) => address.trim() === ""))
      throw new UsageError(
        "Use --set or --file with at least one address. Use --clear to empty the allowlist.",
      );

    const context = await taskContext(parsed, io, dependencies);
    signedIn(context);
    if (edits) {
      const { addresses, added, removed } = await editPoolAllowlistTask(context, {
        id,
        ...(add === undefined ? {} : { add }),
        ...(remove === undefined ? {} : { remove }),
      });
      const summary =
        added.length || removed.length
          ? `Allowlist replaced. Added ${added.length} and removed ${removed.length}.`
          : "Allowlist membership is unchanged.";
      taskOutput(io, json, context, verb, { addresses, added, removed }, [...addresses, summary]);
      return;
    }

    const result =
      addresses === undefined
        ? await poolAllowlistTask(context, { id })
        : await replacePoolAllowlistTask(context, { id, addresses });
    const summary =
      addresses === undefined
        ? `Allowlist has ${result.addresses.length} addresses.`
        : `Allowlist replaced with ${result.addresses.length} addresses.`;
    taskOutput(io, json, context, verb, { addresses: result.addresses }, [
      ...result.addresses,
      summary,
    ]);
    return;
  }

  const count = parsed.one("--create");
  const key = parsed.one("--idempotency-key");
  if (key !== undefined && count === undefined)
    throw new UsageError("--idempotency-key requires --create.");
  if (count !== undefined && !/^\d+$/u.test(count))
    throw new UsageError("--create expects an integer from 1 to 5,000.");

  const context = await taskContext(parsed, io, dependencies);
  const target = signedIn(context);
  if (count === undefined) {
    const { invites } = await poolInvitesTask(context, { id });
    if (json) taskOutput(io, true, context, verb, { invites }, []);
    else for (const invite of invites) io.stdout(terminalText(invite.code));
    return;
  }
  const { codes, idempotencyKey } = await createPoolInvitesTask(context, {
    id,
    count: Number(count),
    ...(key === undefined ? {} : { idempotencyKey: key }),
  }).catch((error: unknown) => {
    const failure = mapTaskError(error);
    if (!(failure instanceof TaskCommandError)) throw error;
    const replayKey = failure.details?.idempotencyKey;
    if (typeof replayKey !== "string") throw error;
    const retryCommand = `vapi task pool-invites ${id} --create ${Number(count)} --account ${target.name} --idempotency-key ${replayKey}${json ? " --json" : ""}`;
    throw new TaskCommandError(
      failure.code,
      `${failure.message}\n${retryCommand}`,
      failure.manifestHash,
      failure.prefixCode,
      {
        ...failure.details,
        retryCommand,
      },
    );
  });
  if (json) {
    taskOutput(io, true, context, verb, { codes, idempotencyKey }, []);
  } else {
    for (const code of codes) io.stdout(terminalText(code));
    io.stderr(`Created ${codes.length} invite codes. Idempotency key ${idempotencyKey}.`);
  }
}
