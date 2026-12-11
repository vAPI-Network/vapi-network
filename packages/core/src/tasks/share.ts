import { z } from "zod";

import { terminalText } from "./terminal-text.js";

function shareUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url;
  } catch {
    // An invalid URL cannot be included in a share card.
  }
}

const httpsUrlSchema = z.string().refine((value) => shareUrl(value) !== undefined);
const shareRoleSchema = z.enum(["worker", "poster"]);
const shareVariantSchema = z.object({
  text: z.string(),
  imageUrl: httpsUrlSchema,
  receiptUrl: httpsUrlSchema,
  role: shareRoleSchema.optional(),
});

export const taskShareSchema = shareVariantSchema.extend({ role: shareRoleSchema });
export const taskShareVariantsSchema = z.object({
  worker: shareVariantSchema,
  poster: shareVariantSchema,
});

export type TaskShare = z.infer<typeof taskShareSchema>;
export type TaskShareVariants = z.infer<typeof taskShareVariantsSchema>;

export const milestoneShareFields = {
  share: taskShareSchema.optional().catch(undefined),
  shareVariants: taskShareVariantsSchema.optional().catch(undefined),
};

const shareFieldsSchema = z.object(milestoneShareFields);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function privateMilestone(milestones: unknown[], orderId: string, index: number) {
  for (const entry of milestones) {
    const milestone = record(entry);
    if (
      milestone?.ordinal === index + 1 &&
      (milestone.workOrderId === undefined || milestone.workOrderId === orderId)
    )
      return milestone;
  }
  const positional = record(milestones[index]);
  if (
    positional &&
    !("ordinal" in positional) &&
    (positional.workOrderId === undefined || positional.workOrderId === orderId)
  )
    return positional;
}

/** Cards are display data. Partial views must not turn a confirmed release into an error. */
export function releaseTaskShare(
  operationResult: unknown,
  refreshedView: unknown,
  orderId: string,
  milestoneIndex: number,
): { share?: TaskShare; shareVariants?: TaskShareVariants } {
  try {
    const result = record(operationResult);
    const view = record(refreshedView);
    const order = record(view?.workOrder);
    const lifecycle = record(view?.lifecycle ?? order?.lifecycle);
    const validIndex = Number.isSafeInteger(milestoneIndex) && milestoneIndex >= 0;
    const milestone =
      validIndex && order?.id === orderId && Array.isArray(order.milestones)
        ? privateMilestone(order.milestones, orderId, milestoneIndex)
        : undefined;
    const lifecycleMilestone: unknown =
      validIndex &&
      (order?.id === undefined || order.id === orderId) &&
      lifecycle?.shape === "task" &&
      Array.isArray(lifecycle.milestones)
        ? lifecycle.milestones[milestoneIndex]
        : undefined;
    const candidates = [
      result?.orderId === orderId ? result.milestone : undefined,
      result?.orderId === orderId ? result : undefined,
      milestone,
      lifecycleMilestone,
    ];
    let share: TaskShare | undefined;
    let shareVariants: TaskShareVariants | undefined;
    for (const candidate of candidates) {
      const parsed = shareFieldsSchema.safeParse(candidate);
      if (!parsed.success) continue;
      share ??= parsed.data.share;
      shareVariants ??= parsed.data.shareVariants;
      if (share && shareVariants) break;
    }
    return { ...(share ? { share } : {}), ...(shareVariants ? { shareVariants } : {}) };
  } catch {
    return {};
  }
}

export function taskShareLines(share: TaskShare | undefined): string[] {
  if (!share) return [];
  const receipt = shareUrl(share.receiptUrl);
  return receipt ? [terminalText(share.text), terminalText(receipt.href)] : [];
}
