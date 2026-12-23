import { join } from "node:path";

import {
  DEFAULT_MAX_PER_TASK_USD,
  withFileLock,
  type AgentProfile,
  type SpendCaps,
  type WalletTaskPolicy,
} from "@vapi-network/core";
import { registeredAgentProfileSchema } from "@vapi-network/mcp";

import { UsageError } from "./args.js";
import { personAtTerminal } from "./person-gate.js";
import type { CliDependencies } from "./cli-context.js";

type Limits = SpendCaps & {
  ceilingAtomic: bigint | null;
  maxPerTaskUsd: number;
  approveAboveUsd: number;
};
type Limit = keyof Limits;
type RequestedLimits = { [K in Limit]?: Limits[K] | undefined };

/** Serializes CLI operations that change which profile or account policy applies. */
export async function withTaskPolicyLock<T>(home: string, operation: () => Promise<T>): Promise<T> {
  return await withFileLock(join(home, ".task-policy.lock"), operation, {
    lockedMessage: "Another command is updating account limits or an agent profile. Retry shortly.",
  });
}

export function taskLimitsWithoutProfile(policy: Readonly<WalletTaskPolicy> | undefined) {
  return {
    maxPerTaskUsd: policy?.maxPerTaskUsd ?? DEFAULT_MAX_PER_TASK_USD,
    approveAboveUsd:
      policy?.approveAboveUsd ??
      registeredAgentProfileSchema.shape.approveAboveUsd.parse(undefined),
  };
}

export function checkTaskPolicyTransition(
  before: readonly AgentProfile[],
  after: readonly AgentProfile[],
  policy: Readonly<WalletTaskPolicy> | undefined,
  dependencies: CliDependencies,
  command: string,
): void {
  // Task policy selection rejects multiple matching profiles, even for zero-dollar limits.
  if (after.length > 1) return;
  const fallback = taskLimitsWithoutProfile(policy);
  const current =
    before.length > 1 ? { maxPerTaskUsd: -1, approveAboveUsd: -1 } : (before[0] ?? fallback);
  checkLimitRaises(
    current,
    after[0] ?? fallback,
    dependencies,
    command,
    () => "Raising a task limit is a decision for a person.",
  );
}

function raisedLimits(current: RequestedLimits, requested: RequestedLimits): Limit[] {
  const raised: Limit[] = [];
  if (
    requested.maxPerTaskUsd !== undefined &&
    current.maxPerTaskUsd !== undefined &&
    requested.maxPerTaskUsd > current.maxPerTaskUsd
  )
    raised.push("maxPerTaskUsd");
  if (
    requested.approveAboveUsd !== undefined &&
    current.approveAboveUsd !== undefined &&
    requested.approveAboveUsd > current.approveAboveUsd
  )
    raised.push("approveAboveUsd");
  for (const limit of ["perCallAtomic", "perDayAtomic"] as const) {
    const before = current[limit];
    const after = requested[limit];
    if (before !== undefined && after !== undefined && BigInt(after) > BigInt(before))
      raised.push(limit);
  }
  const ceiling = current.ceilingAtomic;
  const nextCeiling = requested.ceilingAtomic;
  if (
    ceiling != null &&
    nextCeiling !== undefined &&
    (nextCeiling === null || nextCeiling > ceiling)
  )
    raised.push("ceilingAtomic");
  return raised;
}

export function checkLimitRaises(
  current: RequestedLimits,
  requested: RequestedLimits,
  dependencies: CliDependencies,
  command: string,
  decision: (raised: Limit[]) => string,
): Limit[] {
  const raised = raisedLimits(current, requested);
  if (raised.length === 0) return raised;
  const person = personAtTerminal(dependencies);
  if (person.allowed) return raised;
  throw new UsageError(
    `${decision(raised)} Nothing was changed. ${person.reason} Run it yourself in a terminal: ${command}`,
  );
}
