import type { routerPurchaseView } from "@vapi-network/core/router-client";
import { z } from "zod";

export type RuntimeKind = "local";

export type RuntimeState = "running" | "finished" | "failed" | "stopped" | "unknown";

export type RunState = RuntimeState | "starting";

const runSummarySchema = z.object({
  member: z.string(),
  role: z.string().optional(),
  swarm: z.string().optional(),
  runId: z.string(),
  mode: z.enum(["agent", "lead"]),
  endedAt: z.string().optional(),
  parentRunId: z.string().optional(),
});

export const detachedRunSummarySchema = z.discriminatedUnion("kind", [
  runSummarySchema.extend({
    kind: z.literal("local"),
    state: z.enum(["starting", "running", "finished", "failed", "stopped", "unknown"]),
    startedAt: z.string(),
    exitCode: z.number().int().optional(),
    detail: z.string().optional(),
  }),
  runSummarySchema.extend({
    kind: z.literal("railway"),
    state: z.literal("ended"),
    startedAt: z.string().optional(),
    detail: z.string(),
  }),
]);

export type DetachedRunSummary = z.infer<typeof detachedRunSummarySchema>;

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
