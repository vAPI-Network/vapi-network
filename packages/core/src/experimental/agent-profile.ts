import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock } from "../atomic-file.js";

import {
  DEFAULT_MAX_PER_TASK_USD,
  getVapiPaths,
  isMissingFile,
  type WalletTaskPolicy,
} from "../config.js";
import {
  agentProfilePath,
  agentProfileSchema,
  DEFAULT_APPROVE_ABOVE_USD,
  type AgentProfile,
  type AgentProfileInput,
  type AgentProfileParser,
} from "../wallet/agent-profiles.js";

export {
  AGENT_GRANTS,
  agentProfileSchema,
  createAgentProfileSchema,
  DEFAULT_AGENT_TOOLS,
  listAgentProfiles,
  type AgentGrant,
  type AgentProfile,
  type AgentProfileInput,
  type AgentProfileParser,
} from "../wallet/agent-profiles.js";

/** Serializes operations that change which profile or account policy applies. */
export async function withTaskPolicyLock<T>(home: string, operation: () => Promise<T>): Promise<T> {
  return await withFileLock(join(home, ".task-policy.lock"), operation, {
    lockedMessage: "Another command is updating account limits or an agent profile. Retry shortly.",
  });
}

/**
 * What an account keeps of its own task limits while an agent profile holds them: only the
 * values its owner set below the defaults. A higher value is dropped. Removing the profile
 * therefore never brings back an old raise, and never loosens a limit the owner had tightened.
 */
export function accountTaskLimitsUnderProfile(
  current: Readonly<WalletTaskPolicy> | undefined,
): WalletTaskPolicy | undefined {
  const kept: WalletTaskPolicy = {
    ...(current?.maxPerTaskUsd !== undefined && current.maxPerTaskUsd < DEFAULT_MAX_PER_TASK_USD
      ? { maxPerTaskUsd: current.maxPerTaskUsd }
      : {}),
    ...(current?.approveAboveUsd !== undefined &&
    current.approveAboveUsd < DEFAULT_APPROVE_ABOVE_USD
      ? { approveAboveUsd: current.approveAboveUsd }
      : {}),
  };
  return Object.keys(kept).length === 0 ? undefined : kept;
}

export async function readAgentProfile(
  home: string,
  name: string,
  options: { schema?: AgentProfileParser } = {},
): Promise<AgentProfile> {
  const path = agentProfilePath(home, name);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      throw new Error(`No agent named ${name}. Create it with vapi agent create ${name}.`);
    }
    throw error;
  }
  return (options.schema ?? agentProfileSchema).parse(JSON.parse(raw));
}

export async function writeAgentProfile(
  home: string,
  profile: AgentProfileInput,
  options: { schema?: AgentProfileParser } = {},
): Promise<void> {
  const parsed = (options.schema ?? agentProfileSchema).parse(profile);
  const directory = getVapiPaths(home).agentsDir;
  const path = join(directory, `${parsed.name}.json`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(parsed, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  await rename(temporaryPath, path);
}

export async function removeAgentProfile(home: string, name: string): Promise<void> {
  const path = agentProfilePath(home, name);
  try {
    await unlink(path);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
}
