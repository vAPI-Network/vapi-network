import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { isMissingFile } from "../config.js";
import { SwarmError, type SwarmFile } from "./swarm.js";

// Read only worker ownership and lifecycle metadata. Runtime adapters own the
// full records and may reconcile them before this final, fail-closed check.
const runMetadata = {
  v: z.literal(1),
  runId: z.string(),
};
const runSchema = z.discriminatedUnion("kind", [
  z.object({
    ...runMetadata,
    kind: z.literal("local"),
    member: z.object({ swarm: z.string().optional(), account: z.string() }),
    handle: z.object({ ref: z.string() }),
    state: z.enum(["starting", "running", "unknown", "finished", "failed", "stopped"]),
  }),
  // Old remote workers have ended for vAPI. Their files remain as history.
  z.object({ ...runMetadata, kind: z.literal("railway") }),
]);

/** Preserve the fail-closed check for unresolved run metadata during dissolution. */
export async function assertSwarmWorkersStopped(home: string, swarm: SwarmFile): Promise<void> {
  const directory = join(home, "runs");
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
  const blockers: string[] = [];
  for (const file of files.sort()) {
    const match = /^(run_[0-9a-f]{24})\.json$/u.exec(file);
    if (match === null) continue;
    const value = await readWorkerFile(join(directory, file));
    if (value === undefined) continue; // Removed by a concurrent stop.
    const parsed = runSchema.safeParse(value);
    if (!parsed.success || parsed.data.runId !== match[1]) {
      blockers.push(`unresolved run ${match[1]}`);
    }
  }
  if (blockers.length > 0) {
    throw new SwarmError(
      "swarm_workers_active",
      [
        `Swarm ${swarm.name} has unresolved worker records: ${blockers.join(", ")}.`,
        `Stop them first with: vapi swarm stop ${swarm.name} --all`,
        `For tracked runs, use MCP swarm.stop with { "name": "${swarm.name}", "all": true } when its runtime is available.`,
        "Then dissolve again. Nothing was moved.",
      ].join("\n"),
    );
  }
}

async function readWorkerFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    // Corrupt or unreadable state cannot establish that the worker is gone.
    return null;
  }
}
