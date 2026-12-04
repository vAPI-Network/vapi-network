import type { TaskMilestone } from "./chain-port.js";
import type { TasksClient } from "./client.js";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

type IndexWaitOptions = {
  timeoutMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};

/** Poll the authenticated order view without repeating a chain mutation. */
export async function waitForMilestone(
  client: TasksClient,
  input: IndexWaitOptions & {
    orderId: string;
    milestoneId: string;
    target: "created" | "locked" | "delivered" | "released";
  },
): Promise<{
  reached: boolean;
  milestone: TaskMilestone | undefined;
  polls: number;
  elapsedMs: number;
}> {
  const { value: milestone, ...wait } = await pollTaskIndex(
    input,
    "milestone",
    async (signal) => {
      const { workOrder } = await client.getOrder(input.orderId, { signal });
      if (workOrder.id === input.orderId && workOrder.version === "work-order-view-v1")
        return workOrder.milestones.find(
          (item) => item.id === input.milestoneId && item.workOrderId === input.orderId,
        );
    },
    (milestone) => milestone !== undefined && reachedTarget(milestone, input.target),
  );
  return { reached: wait.reached, milestone, polls: wait.polls, elapsedMs: wait.elapsedMs };
}

export async function pollTaskIndex<T>(
  options: IndexWaitOptions,
  subject: "milestone" | "pool",
  read: (signal: AbortSignal) => Promise<T>,
  isReached: (value: T) => boolean,
) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const intervalMs = options.intervalMs ?? 3_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
    throw new RangeError(`The ${subject} wait timeout must be non-negative and finite.`);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0)
    throw new RangeError(`The ${subject} wait interval must be positive and finite.`);
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => new Date());
  const started = now().getTime();
  const deadline = started + timeoutMs;
  let polls = 0;
  let value: T | undefined;

  function result(reached: boolean) {
    return { reached, value, polls, elapsedMs: now().getTime() - started };
  }

  for (;;) {
    const remaining = deadline - now().getTime();
    if (remaining <= 0) return result(false);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(remaining, MAX_TIMER_DELAY_MS));
    let response: T;
    polls++;
    try {
      response = await read(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return result(false);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (controller.signal.aborted || now().getTime() >= deadline) return result(false);
    value = response;
    if (isReached(value)) return result(true);
    await sleep(Math.min(intervalMs, deadline - now().getTime()));
  }
}

function reachedTarget(
  milestone: TaskMilestone,
  target: "created" | "locked" | "delivered" | "released",
): boolean {
  switch (target) {
    case "created":
      return milestone.escrowState !== null;
    case "locked":
      return ["locked", "submitted", "disputed", "resolved"].includes(milestone.escrowState ?? "");
    case "delivered":
      return ["submitted", "disputed", "resolved"].includes(milestone.escrowState ?? "");
    case "released":
      return milestone.escrowState === "resolved";
  }
}
