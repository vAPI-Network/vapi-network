import { z } from "zod";
import {
  TaskInputError,
  TaskOperationError,
  parseTaskDuration,
  TASK_LIMITS,
} from "./operation-support.js";
import { formatBaseUnitsUsd, parseUsdToBaseUnits } from "./money.js";
import { orderCategorySchema, taskDeliverableSchema, workPolicyFamilySchema } from "./types.js";
import {
  claimsCloseAtSchema,
  taskTermsSchema,
  type ProofRequirement,
  type TaskTerms,
} from "./v2.js";

/** Open-gate checks an agent can choose. vapi-id admits any wallet holding a live vAPI ID. */
export const POOL_OPEN_CHECKS = ["allowlist", "invite", "vapi-id"] as const;
export type PoolOpenCheck = (typeof POOL_OPEN_CHECKS)[number];

export type TaskPostOptions = {
  shape?: TaskTerms["shape"];
  amountUsd?: string;
  deadline: string;
  claimsCloseAt?: string;
  bounty?: TaskTerms["bounty"];
  pool?: TaskTerms["pool"];
  milestones?: TaskTerms["milestones"];
  deliverable?: string;
  proofSpec?: z.input<typeof taskTermsSchema>["proofSpec"];
  checkin?: TaskTerms["checkin"];
  winners?: number;
  rewardPerWinner?: string;
  choiceWindowSeconds?: number;
  rewardPerClaim?: string;
  budget?: string;
  gate?: "open" | "proven";
  verifier?: "poster" | "vapi";
  openCheck?: PoolOpenCheck;
  requireHuman?: boolean;
  /** Legacy intake. A post sent without shape terms and with `submissions` is a bounty on the API. */
  intake?: "proposals" | "submissions";
};

/**
 * The lead the API requires for a Task and for each of its milestones, measured when the post
 * arrives: the contract's minimum work time (MIN_WORK_TIME, one hour), one hour to award and
 * one hour to fund.
 */
export const TASK_POST_DEADLINE_LEAD_MS = 3 * 3_600_000;
/** Time for the post to reach the API, so a deadline this client accepts is not refused there. */
export const TASK_POST_DEADLINE_MARGIN_MS = 60_000;
const TASK_DEADLINE_TOO_SOON =
  "must be at least 3 hours from now when vAPI receives the post, so the task can still be funded and awarded. Use 181m or more.";

function positive(text: string | undefined, name: string): bigint {
  if (text === undefined) throw new TaskInputError(`${name} is required.`);
  try {
    const value = parseUsdToBaseUnits(text);
    if (value <= 0n || value >= 1n << 256n) throw new Error();
    return value;
  } catch {
    throw new TaskInputError(`${name} must be a positive USDC amount with at most six decimals.`);
  }
}

function prepareClaimCutoff(value: string, shape: TaskTerms["shape"], now: Date, deadline: Date) {
  const invalid = () =>
    new TaskOperationError(
      "claims_close_invalid",
      "The claim cutoff must be a future UTC timestamp or duration before the pool payout deadline.",
    );
  if (shape !== "pool") throw invalid();
  let cutoff: number;
  if (claimsCloseAtSchema.safeParse(value).success) {
    cutoff = Date.parse(value);
  } else if (/^\d+[smhd]$/u.test(value)) {
    try {
      cutoff = now.getTime() + parseTaskDuration(value, now);
    } catch (error) {
      if (error instanceof TaskInputError) throw invalid();
      throw error;
    }
  } else {
    throw invalid();
  }
  const payoutDeadline = Math.floor(deadline.getTime() / 1000) * 1000;
  if (!(now.getTime() < cutoff && cutoff < payoutDeadline)) throw invalid();
  return new Date(cutoff).toISOString();
}

export const taskPostCategorySchema = z.union([workPolicyFamilySchema, orderCategorySchema]);

export function taskPostCategoryFields(category?: z.infer<typeof taskPostCategorySchema>) {
  if (category === undefined) return { policyFamily: "general-digital" as const };
  return {
    policyFamily: workPolicyFamilySchema.parse(category.replace("_", "-")),
    category: orderCategorySchema.parse(category.replace("-", "_")),
  };
}

/** Normalize UI amounts once. Bounty market budgets are per winner; escrow budgets are total. */
export function prepareTaskPost(input: TaskPostOptions, now: Date) {
  // Native hosted fields and the decimal convenience fields describe the same terms.
  const agree = <T>(value: T | undefined, native: T | undefined, name: string): T | undefined => {
    if (value !== undefined && native !== undefined && value !== native)
      throw new TaskInputError(`Conflicting ${name} terms.`);
    return value ?? native;
  };
  if (
    input.bounty &&
    Date.parse(input.bounty.deadlineAt) !== now.getTime() + parseTaskDuration(input.deadline, now)
  )
    throw new TaskInputError("The bounty and task deadlines must match.");
  if (
    input.pool?.openCheck &&
    !(POOL_OPEN_CHECKS as readonly string[]).includes(input.pool.openCheck)
  )
    throw new TaskInputError("Only allowlist, invite and vapi-id open checks are available.");
  input = {
    ...input,
    winners: agree(input.winners, input.bounty?.winners, "winner count"),
    rewardPerWinner: agree(
      input.rewardPerWinner === undefined
        ? undefined
        : formatBaseUnitsUsd(positive(input.rewardPerWinner, "reward per winner")),
      input.bounty ? formatBaseUnitsUsd(input.bounty.rewardPerWinnerBaseUnits) : undefined,
      "reward per winner",
    ),
    choiceWindowSeconds: agree(
      input.choiceWindowSeconds,
      input.bounty?.choiceWindowSeconds,
      "choice window",
    ),
    rewardPerClaim: agree(
      input.rewardPerClaim === undefined
        ? undefined
        : formatBaseUnitsUsd(positive(input.rewardPerClaim, "reward per claim")),
      input.pool ? formatBaseUnitsUsd(input.pool.rewardPerClaimBaseUnits) : undefined,
      "reward per claim",
    ),
    budget: agree(
      input.budget === undefined
        ? undefined
        : formatBaseUnitsUsd(positive(input.budget, "pool budget")),
      input.pool ? formatBaseUnitsUsd(input.pool.budgetBaseUnits) : undefined,
      "pool budget",
    ),
    gate: agree(input.gate, input.pool?.gate, "pool gate"),
    verifier: agree(input.verifier, input.pool?.verifier, "pool verifier"),
    requireHuman: agree(input.requireHuman, input.pool?.requireHuman, "human check"),
    openCheck: agree(
      input.openCheck,
      input.pool?.openCheck as PoolOpenCheck | undefined,
      "open check",
    ),
  };
  const duration = parseTaskDuration(input.deadline, now);
  if (duration < TASK_LIMITS.postDeadlineMinMs)
    throw new TaskInputError("--deadline must be at least 10 minutes from now.");
  const deadline = new Date(now.getTime() + duration);
  const shape = input.shape ?? "task";
  // Without shape terms, the API treats a submissions post as a bounty.
  const includeTerms = Boolean(
    input.shape !== undefined || input.milestones || input.proofSpec || input.checkin,
  );
  const legacyBounty = !includeTerms && input.intake === "submissions";
  const deliverable = taskDeliverableSchema.optional().safeParse(input.deliverable);
  if (!deliverable.success) throw new TaskInputError(deliverable.error.issues[0]!.message);
  if (deliverable.data !== undefined) {
    if (shape === "pool") throw new TaskInputError("A pool cannot use deliverable.");
    if (shape === "task" && input.milestones !== undefined)
      throw new TaskInputError(
        "Use deliverable for a task with one payment, or milestones for several. Not both.",
      );
  }
  const onePayment = deliverable.data !== undefined && shape === "task" && !legacyBounty;
  const claimsCloseAt =
    input.claimsCloseAt === undefined
      ? undefined
      : prepareClaimCutoff(input.claimsCloseAt, shape, now, deadline);
  const deadlineAt = deadline.toISOString();
  if (shape !== "task" && input.milestones !== undefined)
    throw new TaskInputError("Milestones require shape task.");
  if (
    shape !== "bounty" &&
    [input.winners, input.rewardPerWinner, input.choiceWindowSeconds].some((v) => v !== undefined)
  )
    throw new TaskInputError("Winner options require shape bounty.");
  if (
    shape !== "pool" &&
    [
      input.rewardPerClaim,
      input.budget,
      input.gate,
      input.verifier,
      input.openCheck,
      input.requireHuman,
    ].some((v) => v !== undefined)
  )
    throw new TaskInputError("Claim options require shape pool.");
  let amount: bigint;
  const terms: Record<string, unknown> = {
    shape,
    ...(claimsCloseAt === undefined ? {} : { claimsCloseAt }),
    ...(input.milestones === undefined ? {} : { milestones: input.milestones }),
    ...(input.proofSpec === undefined ? {} : { proofSpec: input.proofSpec }),
    ...(input.checkin === undefined ? {} : { checkin: input.checkin }),
  };
  if (shape === "bounty") {
    amount = positive(input.rewardPerWinner ?? input.amountUsd, "--reward-per-winner");
    terms.bounty = {
      winners: input.winners ?? 1,
      rewardPerWinnerBaseUnits: amount.toString(),
      deadlineAt,
      choiceWindowSeconds: input.choiceWindowSeconds ?? 604_800,
    };
  } else if (shape === "pool") {
    amount = positive(input.budget ?? input.amountUsd, "--budget");
    const reward = positive(input.rewardPerClaim, "--reward-per-claim");
    if (reward > amount) throw new TaskInputError("The pool budget must cover at least one claim.");
    terms.pool = {
      rewardPerClaimBaseUnits: reward.toString(),
      budgetBaseUnits: amount.toString(),
      gate: input.gate ?? "proven",
      verifier: input.verifier ?? "poster",
      requireHuman: input.requireHuman,
      ...(input.openCheck ? { openCheck: input.openCheck } : {}),
    };
    if (input.openCheck && input.gate !== "open")
      throw new TaskInputError("Extra checks require --gate open.");
    if (input.gate === "open" && !input.openCheck)
      throw new TaskInputError(
        "An open pool requires --open-check allowlist|invite|vapi-id (allowlist and invite need participants configured separately).",
      );
  } else {
    const lead = legacyBounty
      ? TASK_LIMITS.postDeadlineMinMs
      : TASK_POST_DEADLINE_LEAD_MS + TASK_POST_DEADLINE_MARGIN_MS;
    if (!input.milestones?.length && duration < lead)
      throw new TaskInputError(`Task deadlines ${TASK_DEADLINE_TOO_SOON}`);
    const sum = input.milestones?.reduce((total, item) => total + BigInt(item.amountBaseUnits), 0n);
    amount =
      input.amountUsd === undefined && sum !== undefined
        ? sum
        : positive(input.amountUsd, "--amount");
    if (sum !== undefined && sum !== amount)
      throw new TaskInputError("Milestone amounts must sum to --amount.");
    if (input.milestones?.some((item) => Date.parse(item.deadlineAt) - now.getTime() < lead))
      throw new TaskInputError(
        `Milestone deadlines ${TASK_DEADLINE_TOO_SOON} Creation and funding also check the contract's MIN_WORK_TIME against the chain clock.`,
      );
  }
  if (input.amountUsd !== undefined && positive(input.amountUsd, "--amount") !== amount)
    throw new TaskInputError("--amount conflicts with the shape budget.");
  if (onePayment) {
    terms.milestones = [
      { index: 1, amountBaseUnits: amount.toString(), acceptance: deliverable.data, deadlineAt },
    ];
  }
  const parsed = taskTermsSchema.safeParse(terms);
  if (!parsed.success)
    throw new TaskInputError(parsed.error.issues[0]?.message ?? "Invalid task terms.");
  const escrowAmount = amount * BigInt(shape === "bounty" ? (input.winners ?? 1) : 1);
  if (escrowAmount >= 1n << 256n) throw new TaskInputError("Total escrow amount exceeds uint256.");
  const orderFields = {
    ...(includeTerms || onePayment ? parsed.data : {}),
    ...((shape === "bounty" || legacyBounty) && deliverable.data !== undefined
      ? { deliverable: deliverable.data }
      : {}),
  };
  return { terms: parsed.data, orderFields, amount, escrowAmount, deadlineAt };
}

/** A failed funding attempt leaves the posted task available for recovery. */
export function taskPostFundingRecovery(error: unknown, orderId: string) {
  // A plan mismatch means vAPI returned terms other than the posted ones. Funding the same
  // task again would fund those terms, so the only safe next step is to read it.
  if (error instanceof TaskOperationError && error.code === "v2_plan_mismatch")
    return {
      funding: { state: "refused" },
      next: { command: `vapi task show ${orderId}` },
    } as const;
  const nothingSigned =
    error instanceof TaskOperationError && error.details?.nothingSigned === true;
  return {
    funding: { state: nothingSigned ? "not_started" : "unknown" },
    next: { command: `vapi task ${nothingSigned ? "fund" : "show"} ${orderId}` },
  } as const;
}

export function parseTaskMilestone(text: string, index: number, now: Date) {
  const parts = text.split("|");
  if (parts.length !== 3)
    throw new TaskInputError('--milestone must be "amount|acceptance|deadline".');
  return {
    index,
    amountBaseUnits: positive(parts[0]!.trim(), "milestone amount").toString(),
    acceptance: parts[1]!.trim(),
    deadlineAt: new Date(now.getTime() + parseTaskDuration(parts[2]!.trim(), now)).toISOString(),
  };
}
export function parseTaskProof(text: string): ProofRequirement {
  const separator = text.indexOf(":");
  const preset = separator < 0 ? text : text.slice(0, separator);
  // Media needs kinds on the wire. The shorthand accepts both capture types.
  const requirement = {
    preset,
    ...(preset === "media" ? { kinds: ["photo", "video"] } : {}),
    ...(separator < 0 ? {} : { mustContain: text.slice(separator + 1) }),
  };
  const parsed = taskTermsSchema.shape.proofSpec.unwrap().safeParse([requirement]);
  if (!parsed.success)
    throw new TaskInputError(`Invalid --proof: ${parsed.error.issues[0]?.message ?? text}`);
  return (parsed.data as ProofRequirement[])[0]!;
}
