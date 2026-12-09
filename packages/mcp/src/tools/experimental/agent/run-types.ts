import type { routerPurchaseView } from "@vapi-network/core/router-client";

export type RuntimeKind = "local" | "railway";

export type RuntimeState = "running" | "finished" | "failed" | "stopped" | "unknown";

export type RunState = RuntimeState | "starting" | "orphaned" | "forgotten";

export type DetachedRunSummary = {
  member: string;
  role?: string;
  swarm?: string;
  runId: string;
  kind: RuntimeKind;
  mode: "agent" | "lead";
  state: RunState;
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  parentRunId?: string;
  detail?: string;
  forgottenAt?: string;
  confirmedBy?: "cli";
};

export type DetachedSwarmRunResult = {
  detached: true;
  runId: string;
  mode: "lead" | "each";
  kind: RuntimeKind;
  runs: DetachedRunSummary[];
  skipped: Array<{ member: string; role: string; reason: string }>;
};

export type SwarmRunMode = "lead" | "each";

export type RunSwarmOptions = {
  name: string;
  task: string;
  mode: SwarmRunMode;
  lead?: string;
  budgetUsd?: string;
  drawUsd?: string;
  concurrency?: number;
  runId?: string;
};

export type SwarmRunInput = Omit<RunSwarmOptions, "mode" | "concurrency" | "runId"> & {
  mode?: SwarmRunMode;
};

export type SwarmRunMemberResult = {
  member: string;
  role: string;
  runId: string | null;
  parentRunId?: string;
  answer: string | null;
  stoppedBecause: { reason: string; detail?: string } | null;
  spentUsd: number | null;
  budgetUsd: number;
  status: "finished" | "stopped" | "error" | "skipped";
  reason?: string;
  refills?: Array<ReturnType<typeof routerPurchaseView>>;
};

export type SwarmRunResult = {
  runId: string;
  mode: SwarmRunMode;
  members: SwarmRunMemberResult[];
  drawUsedUsd: number;
  drawLimitUsd: number;
  net: Array<{
    member: string;
    balanceUsd: string;
    allocatedInUsd: string;
    sweptOutUsd: string;
    netUsd: string;
  }>;
  netError?: string;
};
