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
const shareVariantSchema = z.looseObject({
  text: z.string(),
  imageUrl: httpsUrlSchema,
  receiptUrl: httpsUrlSchema,
  role: shareRoleSchema.optional(),
});

export const taskShareSchema = shareVariantSchema.extend({ role: shareRoleSchema });
export const taskShareVariantsSchema = z.looseObject({
  worker: shareVariantSchema,
  poster: shareVariantSchema,
});

export type TaskShare = z.infer<typeof taskShareSchema>;
export type TaskShareVariants = z.infer<typeof taskShareVariantsSchema>;

export const milestoneShareFields = {
  share: taskShareSchema.optional().catch(undefined),
  shareVariants: taskShareVariantsSchema.optional().catch(undefined),
};

export function taskShareLines(share: TaskShare | undefined): string[] {
  if (!share) return [];
  const receipt = shareUrl(share.receiptUrl);
  return receipt ? [terminalText(share.text), terminalText(receipt.href)] : [];
}
