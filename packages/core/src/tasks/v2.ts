/** Tasks v2 wire contracts, mirrored from vapi-app tasks-v1 (T7, PR #468).
 * Apache-2.0. Keep base-unit amounts as strings across every transport boundary.
 */
import { z } from "zod";
import { TaskInputError, TaskOperationError } from "./task-errors.js";
import { milestoneShareFields } from "./share.js";

const amount = z.string().regex(/^[1-9][0-9]*$/u);
const instant = z.iso.datetime();
export const claimsCloseAtSchema = instant.refine((value) => !/\.\d{4}/u.test(value));
const label = { label: z.string().trim().min(1).max(200).optional() };
const contains = { mustContain: z.string().min(1).max(8_000).optional() };
export const proofRequirementSchema = z.discriminatedUnion("preset", [
  z.strictObject({ preset: z.literal("link"), ...label, ...contains }),
  z.strictObject({ preset: z.literal("file"), ...label }),
  z.strictObject({
    preset: z.literal("x-post"),
    ...label,
    ...contains,
    holdForSeconds: z.number().int().positive().optional(),
  }),
  z.strictObject({
    preset: z.literal("onchain-tx"),
    ...label,
    chain: z.enum(["base", "base-sepolia", "solana"]).optional(),
  }),
  z
    .strictObject({
      preset: z.literal("pr"),
      ...label,
      ...contains,
      repository: z
        .string()
        .regex(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/u)
        .optional(),
      merged: z.literal(true).optional(),
      challenge: z.literal(true).optional(),
    })
    .refine(
      // Server rule: a repository binding needs all three fields, or none.
      (pr) =>
        [pr.repository, pr.merged, pr.challenge].every((v) => v === undefined) ||
        [pr.repository, pr.merged, pr.challenge].every((v) => v !== undefined),
      "repository, merged and challenge go together",
    ),
  z.strictObject({
    preset: z.literal("text"),
    ...label,
    minLength: z.number().int().positive().optional(),
  }),
  z.strictObject({
    preset: z.literal("media"),
    ...label,
    maxSizeMb: z.number().positive().max(200).optional(),
    kinds: z
      .array(z.enum(["photo", "video"]))
      .min(1)
      .max(2)
      .refine((items) => new Set(items).size === items.length),
    window: z
      .strictObject({
        fromIso: z.iso.datetime({ offset: true }),
        toIso: z.iso.datetime({ offset: true }),
      })
      .refine((value) => Date.parse(value.fromIso) <= Date.parse(value.toIso))
      .optional(),
    geofence: z
      .strictObject({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        radiusKm: z.number().positive(),
      })
      .optional(),
  }),
]);
const proofItems = z.array(proofRequirementSchema).min(1).max(6);
export const proofSpecSchema = z.union([
  proofItems,
  z.strictObject({ items: proofItems, anyOf: z.boolean().optional() }),
]);
export const taskShapeSchema = z.enum(["task", "bounty", "pool"]);
export const checkinCadenceSchema = z.enum(["none", "6h", "24h", "72h", "7d"]);
export const declaredMilestonesSchema = z
  .array(
    z.strictObject({
      index: z.number().int().min(1).max(5),
      amountBaseUnits: amount,
      acceptance: z.string().trim().min(1).max(2_000),
      deadlineAt: instant,
    }),
  )
  .min(1)
  .max(5)
  .refine(
    (items) => items.every((item, index) => item.index === index + 1),
    "Milestone indices must be consecutive, starting at 1",
  );
export const bountyTermsSchema = z.strictObject({
  winners: z.number().int().min(1).max(50),
  rewardPerWinnerBaseUnits: amount,
  deadlineAt: instant,
  choiceWindowSeconds: z.number().int().positive().optional(),
});
export const poolTermsSchema = z.strictObject({
  rewardPerClaimBaseUnits: amount,
  budgetBaseUnits: amount,
  gate: z.enum(["open", "proven"]).optional(),
  verifier: z.enum(["poster", "vapi"]).optional(),
  openCheck: z.enum(["allowlist", "invite", "x-age", "phone", "vapi-id"]).optional(),
  requireHuman: z.boolean().optional(),
});
// Only true is a declared term. Older servers reject even a false key, and including it
// in the canonical JSON would change the terms hash of an existing pool.
function declaredPool({ requireHuman, ...pool }: z.infer<typeof poolTermsSchema>) {
  return requireHuman === true ? { ...pool, requireHuman } : pool;
}

export function poolPostForWire<
  T extends { shape?: string; pool?: z.input<typeof poolTermsSchema> },
>(order: T) {
  if (order.pool?.requireHuman === undefined) return order;
  if (order.shape !== "pool") throw new TaskInputError("The human check requires shape pool.");
  return { ...order, pool: declaredPool(poolTermsSchema.parse(order.pool)) };
}

export function checkPostedPool(
  order: { pool?: { requireHuman?: boolean } },
  { workOrder }: { workOrder: { id: string; terms?: TaskTerms } },
) {
  const expected = order.pool?.requireHuman === true;
  if (
    (expected && workOrder.terms?.shape !== "pool") ||
    expected !== (workOrder.terms?.pool?.requireHuman === true)
  )
    throw new TaskOperationError(
      "v2_plan_mismatch",
      `Task ${workOrder.id} was posted with a different human check. Review it with vapi task show ${workOrder.id} before funding. Do not post again.`,
      undefined,
      { orderId: workOrder.id },
    );
}

export const taskTermsFields = {
  shape: taskShapeSchema.optional(),
  milestones: declaredMilestonesSchema.optional(),
  proofSpec: proofSpecSchema.optional(),
  checkin: checkinCadenceSchema.optional(),
  // vapi-app shared/order-terms.ts: the poster's worker bond in basis points of the principal.
  // It is part of the frozen terms hash, so it is bound to the clone's termsHash and terms().
  workerBondBp: z.number().int().min(0).max(2000).optional(),
  bounty: bountyTermsSchema.optional(),
  pool: poolTermsSchema.overwrite(declaredPool).optional(),
  claimsCloseAt: claimsCloseAtSchema.optional(),
};
/**
 * Every declared term vAPI freezes into an order's on-chain terms hash (vapi-app
 * shared/order-terms.ts orderTermsSchema). Hashing reads a hosted order with these fields; a
 * missing one makes the client hash other terms than vAPI and refuse vAPI's escrow. `share`,
 * `skills` and `location` are set on vAPI, not by this client's post input.
 */
export const declaredTermsFields = {
  ...taskTermsFields,
  share: z.strictObject({ public: z.boolean() }).optional(),
  skills: z.array(z.string()).max(10).optional(),
  location: z
    .strictObject({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
    .optional(),
};
export function checkClaimCutoffShape(
  terms: { shape?: string; claimsCloseAt?: string },
  context: z.RefinementCtx,
) {
  if (terms.claimsCloseAt !== undefined && terms.shape !== "pool")
    context.addIssue({
      code: "custom",
      path: ["claimsCloseAt"],
      message: "A claim cutoff requires a pool.",
    });
}

export const declaredTaskTermsSchema = z
  .object(declaredTermsFields)
  .superRefine(checkClaimCutoffShape);
export const taskTermsSchema = z
  .looseObject({
    ...taskTermsFields,
    shape: taskShapeSchema,
    liveness: z
      .looseObject({
        nextDueAt: instant.nullable().optional(),
        stalledAt: instant.nullable().optional(),
      })
      .optional(),
  })
  .superRefine(checkClaimCutoffShape);
export const checkinInputSchema = z.strictObject({
  status: z.enum(["on-track", "blocked", "need-input"]),
  note: z.string().trim().min(1).max(1_000),
  link: z
    .url({ protocol: /^https?$/u })
    .max(2_048)
    .optional(),
});
export const checkinResponseSchema = z.looseObject({
  entries: z.array(
    checkinInputSchema.extend({
      at: instant,
      byAddress: z.string(),
      idempotencyKey: z.uuid().optional(),
    }),
  ),
  nextDueAt: instant.optional(),
  stalledAt: instant.optional(),
});
export const nextActionSchema = z.looseObject({
  action: z.enum([
    "award",
    "release",
    "deliver",
    "counter-evidence",
    "checkin",
    "judge",
    "none",
    "answer",
    // Award consent: the poster asks a provider to sign, then the provider signs.
    "request-consent",
    "sign-consent",
    // A funded task past its award cutoff: the poster cancels the offer and is refunded.
    "cancel-offer",
    // A bounty in judging, as the hosted task view names it for the poster.
    "pick_winners",
  ]),
  amountBaseUnits: amount.optional(),
  dueAt: instant.optional(),
});
const lifecycleOutcomeFields = {
  cause: z.number().int().min(1).max(6).optional(),
  disputed: z.boolean().optional(),
  disputeWinner: z.number().int().min(0).max(3).optional(),
  summary: z.string().optional(),
};
const lifecycleMilestone = z.looseObject({
  ...milestoneShareFields,
  ...lifecycleOutcomeFields,
  /**
   * vAPI's milestone id. A task with an indexed escrow is projected from chain state, whose
   * milestones carry only their escrow index `i` (0-based), so either may be absent.
   */
  id: z.string().optional(),
  i: z.number().int().min(0).max(4).optional(),
  status: z.enum(["pending", "submitted", "released", "refunded", "disputed", "split"]),
  amountBaseUnits: amount,
  dueAt: instant.optional(),
});
export const taskLifecycleSchema = z.union([
  z.looseObject({
    shape: z.literal("task"),
    ...lifecycleOutcomeFields,
    state: z.enum(["Draft", "Open", "Active", "Settled", "Refunded", "Cancelled"]),
    substate: z.enum(["InProgress", "Submitted", "Stalled", "Disputed"]).optional(),
    milestones: z.array(lifecycleMilestone),
  }),
  z.looseObject({
    shape: z.literal("bounty"),
    state: z.enum(["Draft", "Open", "Judging", "Awarded", "Refunded", "Cancelled"]),
    amountBaseUnits: amount.optional(),
    dueAt: instant.optional(),
  }),
  z.looseObject({ shape: z.literal("pool"), state: z.enum(["Draft", "Open", "Paused", "Closed"]) }),
]);
const knownAction = (value: unknown) => nextActionSchema.shape.action.safeParse(value).success;
/**
 * vAPI adds next actions over time. A name this client does not know reads as `null` ("there
 * is an action, this version cannot name it") instead of failing the whole read. An absent
 * field stays absent. Anything else is refused as before: a known action with a malformed
 * field, and a literal null, which vAPI never sends.
 */
const viewNextActionSchema = z
  .unknown()
  .transform((value, context): z.infer<typeof nextActionSchema> | null => {
    if (
      typeof value === "object" &&
      value !== null &&
      "action" in value &&
      typeof value.action === "string" &&
      !knownAction(value.action)
    )
      return null;
    const parsed = nextActionSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    for (const { message, path } of parsed.error.issues)
      context.issues.push({ code: "custom", message, path, input: value });
    return z.NEVER;
  })
  .optional();
/**
 * The next action of a hosted view. The view's own field wins whenever vAPI sent it, also when
 * its name is not known here (`null`); the order's field is read only when the view has none.
 * Pass only fields that a schema has validated: a public card has no validated order.
 */
export function viewNextAction(view: {
  nextAction?: TaskNextAction | null | undefined;
  workOrder?: { nextAction?: TaskNextAction | null | undefined };
}): TaskNextAction | null {
  if (view.nextAction !== undefined) return view.nextAction;
  if (view.workOrder?.nextAction !== undefined) return view.workOrder.nextAction;
  return { action: "none" };
}
/**
 * Set once a task can no longer be funded or awarded: "funded" when its budget is in escrow, so
 * the poster cancels the offer for a refund. A value this client does not know is left out.
 */
export const taskExpiredSchema = z.enum(["unfunded", "funded"]).optional().catch(undefined);
export const taskViewFields = {
  terms: taskTermsSchema.optional(),
  lifecycle: taskLifecycleSchema.nullable().optional(),
  nextAction: viewNextActionSchema,
};
const pendingActionSchema = nextActionSchema
  .extend({
    orderId: z.string().regex(/^[A-Za-z0-9_-]+$/u),
    title: z.string(),
    /** Short server text for the action, such as "2 unanswered questions" or "Pick winners". */
    label: z.string().optional(),
    role: z.enum(["poster", "worker"]),
    clientVerb: z.string(),
    deepLink: z.string(),
  })
  .refine(
    // The exact links vAPI sends (pending-actions.service.ts in the vAPI app).
    ({ action, orderId, deepLink }) =>
      deepLink ===
      (action === "answer" ? `/tasks/${orderId}#task-questions-title` : `/orders/${orderId}`),
    { path: ["deepLink"], message: "Expected a link to this order for its pending action" },
  );
export const pendingActionsResponseSchema = z.looseObject({
  pendingActions: z
    .array(z.looseObject({ action: z.string() }))
    .transform((items) => items.filter(({ action }) => knownAction(action)))
    .pipe(z.array(pendingActionSchema)),
});
export type TaskTerms = z.infer<typeof taskTermsSchema>;
export type TaskShape = z.infer<typeof taskShapeSchema>;
export type TaskLifecycle = z.infer<typeof taskLifecycleSchema>;
export type TaskNextAction = z.infer<typeof nextActionSchema>;
export type CheckinInput = z.infer<typeof checkinInputSchema>;
export type CheckinResponse = z.infer<typeof checkinResponseSchema>;
export type PendingActionsResponse = z.infer<typeof pendingActionsResponseSchema>;
export type ProofRequirement = z.infer<typeof proofRequirementSchema>;

/** Typed payloads for the Tasks v2 alerts. Existing event envelopes remain forward compatible. */
export type TasksV2Event =
  | { type: "task.claimed"; payload: { taskId: string; submissionCount: 1 } }
  | {
      type: "task.judging";
      payload: { taskId: string; submissionCount: number; choiceDeadline: string };
    }
  | {
      type: "task.checkin";
      payload: { taskId: string; status: CheckinInput["status"]; note?: string; link?: string };
    }
  | { type: "task.stalled"; payload: { taskId: string; reason?: string } }
  | { type: "task.question" | "task.answer"; payload: { taskId: string; questionId?: string } }
  | {
      type: "task.reply";
      payload: { taskId: string; questionId?: string; replyId?: string };
    }
  | { type: "task.milestone" | "task.released"; payload: { taskId: string; milestoneId?: string } };
