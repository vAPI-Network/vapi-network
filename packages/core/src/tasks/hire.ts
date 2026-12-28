import { z } from "zod";

import { TASK_OFFER_TIERS } from "./provider.js";
import { tasksResponseSchemas, workPolicyFamilySchema } from "./types.js";

/** Only the server selects the price, provider and terms of a package. */
export const hireInputSchema = z.strictObject({
  offerId: z.uuid().toLowerCase(),
  packageTier: z.enum(TASK_OFFER_TIERS),
  brief: z.string().trim().min(10).max(8000),
  title: z.string().trim().min(3).max(120).optional(),
  policyFamily: workPolicyFamilySchema.optional(),
});
export type HireInput = z.input<typeof hireInputSchema>;

export const hiredOrderSchema = tasksResponseSchemas.createOrder
  .refine(
    ({ workOrder }) => workOrder.role === "client" && workOrder.invitedProviderAddress !== null,
    "Expected an invited order for the buyer.",
  )
  .transform(({ workOrder }) => ({ action: "created" as const, workOrder }));

const savedDraftSchema = z.object({
  error: z.object({ code: z.literal("draft_saved") }),
  draftId: z.uuid(),
  url: z.string(),
});

/** A draft is a completed write. Never forward the refusal message or an arbitrary payment link. */
export function ownerDraft(raw: string, origin: string, token?: string) {
  const draft = savedDraftSchema.safeParse(JSON.parse(raw));
  if (!draft.success) return;
  const { draftId, url } = draft.data;
  if (token?.trim() && draftId.toLowerCase().includes(token.trim().toLowerCase())) return;
  if (url !== origin + "/orders/" + draftId) return;
  return { action: "draft_saved" as const, draftId, url };
}
export type SavedDraft = NonNullable<ReturnType<typeof ownerDraft>>;
export type HireResult = z.output<typeof hiredOrderSchema> | SavedDraft;
