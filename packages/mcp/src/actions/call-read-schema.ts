import { z } from "zod";

export const callReadInputSchema = z.object({ url: z.string() });
export const callReadOutputSchema = z.object({
  status: z.number().int(),
  contentType: z.string().nullable(),
  body: z.unknown(),
});

export type CallReadInput = z.infer<typeof callReadInputSchema>;
export type CallReadOutput = z.infer<typeof callReadOutputSchema>;
