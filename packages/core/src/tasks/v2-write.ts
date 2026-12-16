// SPDX-License-Identifier: Apache-2.0
// Wire contracts mirrored from vapi-app tasks-v1, PR #490 (T11), shared/v2-write.ts
// and client/domain/{chain-operation,v2-operation}. Jury, vote, approve-bond and claim-owed
// actions follow tasks-v1 2621284b3 shared/v2-write.ts. No calldata is built locally.
import { z } from "zod";
import { milestoneShareFields } from "./share.js";
import type { ProofRequirement, TaskTerms } from "./v2.js";

const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/u)
  .transform((v) => v.toLowerCase() as `0x${string}`);
const hex = z
  .string()
  .regex(/^0x(?:[0-9a-fA-F]{2})*$/u)
  .transform((v) => v.toLowerCase() as `0x${string}`);
const hash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/u)
  .transform((v) => v.toLowerCase() as `0x${string}`);
const amount = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/u)
  .refine((v) => BigInt(v) < 2n ** 96n);
export const taskV2IndexSchema = z.number().int().min(0).max(4);
// ProofFill preset boundary extracted from shared/proof-spec.ts (T11).
const labelSchema = z
  .string()
  .max(200)
  .refine((value) => value.trim().length > 0 && value === value.trim());
const httpsUrl = z.url({ protocol: /^https$/ });
// URL parsing can remove internal tabs and line breaks from signed proof.
const httpsSchema = z
  .string()
  .refine((value) => value === value.trim())
  .refine((value) => httpsUrl.safeParse(value).success);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const evmHashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const solanaSignatureSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{87,88}$/);
const base = { label: labelSchema.optional() };
const fillItemSchema = z.discriminatedUnion("preset", [
  z.strictObject({ preset: z.literal("link"), value: httpsSchema, ...base }),
  z.strictObject({ preset: z.literal("file"), value: sha256Schema, ...base }),
  z.strictObject({
    preset: z.literal("x-post"),
    value: httpsSchema.refine((value) =>
      /^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/[A-Za-z0-9_]+\/status\/[0-9]+\/?(?:[?#].*)?$/.test(
        value,
      ),
    ),
    ...base,
  }),
  z.strictObject({
    preset: z.literal("onchain-tx"),
    value: z.union([evmHashSchema, solanaSignatureSchema]),
    ...base,
  }),
  z.strictObject({
    preset: z.literal("pr"),
    value: httpsSchema.refine((value) =>
      /^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*\/?(?:[?#].*)?$/.test(
        value,
      ),
    ),
    ...base,
  }),
  z.strictObject({ preset: z.literal("text"), value: z.string().min(1).max(24_000), ...base }),
  z.strictObject({ preset: z.literal("media"), value: z.uuid(), ...base }),
]);

export const taskV2ProofSchema = z
  .array(fillItemSchema)
  .min(1)
  .max(20)
  .overwrite((proof) => {
    // An omitted field and an explicitly undefined field have the same wire representation.
    for (const fill of proof) {
      for (const [key, value] of Object.entries(fill)) {
        if (value === undefined) Reflect.deleteProperty(fill, key);
      }
    }
    return proof;
  });

/** Match proof slots the same way as the hosted claim form's validateFill. */
export function matchesPoolProofSpec(
  spec: NonNullable<TaskTerms["proofSpec"]>,
  proof: z.output<typeof taskV2ProofSchema>,
): boolean {
  const requirements = Array.isArray(spec) ? spec : spec.items;
  const matches = (requirement: ProofRequirement, fill: (typeof proof)[number]) =>
    fill.preset === requirement.preset &&
    (requirement.label === undefined || fill.label === requirement.label) &&
    (requirement.preset !== "text" || fill.value.trim().length >= (requirement.minLength ?? 1)) &&
    (requirement.preset !== "onchain-tx" ||
      requirement.chain === undefined ||
      (requirement.chain === "solana" ? solanaSignatureSchema : evmHashSchema).safeParse(fill.value)
        .success);

  if (!Array.isArray(spec) && spec.anyOf)
    return requirements.some((requirement) => proof.some((fill) => matches(requirement, fill)));

  // Each requirement needs its own fill. Move an earlier match if a later slot needs it.
  const assigned = new Map<number, ProofRequirement>();
  const assign = (requirement: ProofRequirement, seen: Set<number>): boolean =>
    proof.some((fill, index) => {
      if (seen.has(index) || !matches(requirement, fill)) return false;
      seen.add(index);
      const previous = assigned.get(index);
      if (previous && !assign(previous, seen)) return false;
      assigned.set(index, requirement);
      return true;
    });
  return requirements.every((requirement) => assign(requirement, new Set()));
}

export const taskV2ConsentNonceSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/u)
  .pipe(z.string().refine((v) => BigInt(v) <= 2n ** 128n - 1n, "Nonce must fit uint128"));
const i = taskV2IndexSchema;
export const taskV2ActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("fund") }),
  z.strictObject({ action: z.literal("award"), worker: address }),
  z.strictObject({ action: z.literal("award-bounty"), winners: z.array(address).min(1).max(50) }),
  z.strictObject({
    action: z.literal("commit-submission"),
    proposalId: z.uuid(),
    // The entry hash the client computed from its own stored signed entry; the plan guard
    // binds the calldata to it. commitBountyEntryTask fills it in.
    expectedSubmissionHash: hash,
  }),
  z.strictObject({ action: z.literal("withdraw-submission") }),
  z.strictObject({ action: z.literal("submit"), i, proof: taskV2ProofSchema }),
  z.strictObject({ action: z.literal("approve"), i }),
  z.strictObject({ action: z.literal("reject"), i, reason: z.string().trim().min(1).max(8000) }),
  z.strictObject({ action: z.literal("finalize"), i }),
  z.strictObject({ action: z.literal("close-rejected"), i }),
  z.strictObject({ action: z.literal("bump-consent-nonce"), newNonce: taskV2ConsentNonceSchema }),
  z.strictObject({ action: z.literal("prune-reviewer"), reviewer: address }),
  z.strictObject({
    action: z.literal("prune-reviewers"),
    reviewers: z.array(address).min(1).max(250),
  }),
  z.strictObject({ action: z.literal("cancel-offer") }),
  z.strictObject({ action: z.literal("cancel-remainder") }),
  z.strictObject({ action: z.literal("expire") }),
  z.strictObject({ action: z.literal("refund") }),
  z.strictObject({
    action: z.literal("pay-claim"),
    claimant: address,
    claim: z.uuid().toLowerCase().optional(),
  }),
  // Closes a pool and refunds its whole balance to the poster (poster any time, anyone after the deadline).
  z.strictObject({ action: z.literal("close") }),
  z.strictObject({ action: z.literal("raise-dispute"), i, evidence: z.string().min(1).max(8000) }),
  z.strictObject({
    action: z.literal("counter-evidence"),
    i,
    evidence: z.string().min(1).max(8000),
  }),
  z.strictObject({ action: z.literal("resolve-unmatched"), i }),
  z.strictObject({ action: z.literal("split"), i, toWorker: amount }),
  // Jury steps on one disputed milestone; each targets DisputeResolverV3.
  z.strictObject({ action: z.literal("open-jury"), i }),
  z.strictObject({ action: z.literal("draw-jury"), i }),
  z.strictObject({ action: z.literal("rearm-draw"), i }),
  z.strictObject({ action: z.literal("resolve"), i }),
  z.strictObject({ action: z.literal("commit-vote"), i, commitment: hash }),
  z.strictObject({
    action: z.literal("reveal-vote"),
    i,
    // DisputeResolverV3 order: Worker = 0, Poster = 1, Split = 2.
    outcome: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    toWorker: amount,
    salt: hash,
  }),
  // The intended worker approves the escrow clone to collect the agreed bond at award.
  z.strictObject({ action: z.literal("approve-bond") }),
  // A party whose payout could not be pushed pulls its own credit, optionally to another address.
  z.strictObject({ action: z.literal("claim-owed"), to: address.optional() }),
]);
export const taskV2ConsentSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("award-consent") }),
  z.strictObject({ action: z.literal("split-consent"), i, toWorker: amount }),
]);
export const taskV2StepSchema = z.enum([
  "v2-fund",
  "v2-approve-usdc",
  "v2-create-pool",
  "v2-create-escrow",
  "v2-award",
  "v2-award-bounty",
  "v2-commit-submission",
  "v2-withdraw-submission",
  "v2-submit",
  "v2-approve",
  "v2-reject",
  "v2-finalize",
  "v2-close-rejected",
  "v2-bump-consent-nonce",
  "v2-prune-reviewer",
  "v2-prune-reviewers",
  "v2-cancel-offer",
  "v2-cancel-remainder",
  "v2-expire",
  "v2-refund",
  "v2-pay-claim",
  "v2-close",
  "v2-raise-dispute",
  "v2-counter-evidence",
  "v2-resolve-unmatched",
  "v2-split",
  "v2-open-jury",
  "v2-draw-jury",
  "v2-rearm-draw",
  "v2-resolve",
  "v2-commit-vote",
  "v2-reveal-vote",
  "v2-claim-owed",
  "v2-claim-reviewer-fee",
  "v2-set-available",
  "v2-reactivate",
]);
export const taskV2PlanSchema = z
  .object({
    version: z.literal("work-transaction-plan-v2"),
    operationId: z.uuid(),
    step: taskV2StepSchema,
    chainId: z.number().int().positive(),
    network: z.string(),
    from: address,
    to: address,
    data: hex,
    value: z.literal("0"),
  })
  .refine((v) => v.network === `eip155:${v.chainId}`, "Plan network must match chain id");
export const taskV2OperationSchema = z
  .object({
    id: z.uuid(),
    kind: z.literal("tasks-v2-write"),
    state: z.enum(["prepared", "submitted", "confirmed", "abandoned"]),
    step: taskV2StepSchema,
    expectedActor: address,
    transactionHash: hash.nullable(),
    // The API returns the plan only while the step is prepared and re-validated; once the
    // transaction is submitted or confirmed, and while a recovery scan runs, it sends null.
    plan: taskV2PlanSchema.nullable(),
  })
  .refine(
    (v) =>
      v.plan === null ||
      (v.plan.operationId === v.id && v.plan.step === v.step && v.plan.from === v.expectedActor),
    "Operation plan binding mismatch",
  )
  .refine(
    (v) => !["submitted", "confirmed"].includes(v.state) || v.transactionHash !== null,
    "Transaction hash required",
  );
export const taskV2OperationResponseSchema = z.looseObject({
  ...milestoneShareFields,
  milestone: z.looseObject(milestoneShareFields).optional().catch(undefined),
  orderId: z.uuid(),
  operation: taskV2OperationSchema,
});
export const taskV2RecoverySchema = taskV2OperationResponseSchema
  .extend({ recovered: z.boolean(), scanComplete: z.boolean() })
  .refine((v) => !v.recovered || v.scanComplete, "Recovery must complete its scan");
export const taskV2AbandonSchema = z
  .looseObject({
    orderId: z.uuid(),
    outcome: z.enum(["abandoned", "recovered", "scanning"]),
    operation: taskV2OperationSchema.nullable(),
  })
  .refine(
    (v) => (v.outcome === "abandoned") === (v.operation === null),
    "Abandon outcome mismatch",
  );
export const taskV2TypedDataSchema = z.strictObject({
  domain: z.strictObject({
    name: z.string(),
    version: z.string(),
    chainId: z.number().int().positive(),
    verifyingContract: address,
  }),
  types: z.record(z.string(), z.array(z.strictObject({ name: z.string(), type: z.string() }))),
  primaryType: z.string().min(1),
  message: z.record(z.string(), z.json()),
});
export const taskV2IntentSchema = z.looseObject({
  kind: z.literal("eip712"),
  operationId: z.string().min(1),
  signer: address,
  typedData: taskV2TypedDataSchema,
});
export const taskV2ConsentResponseSchema = z.looseObject({
  kind: z.literal("consent"),
  workOrderId: z.uuid(),
  consent: z.enum(["award", "split"]),
  signer: address,
  expiry: z.string().regex(/^\d+$/u),
});
/** The poster's request that a provider with a pending offer sign award consent. */
export const taskV2ConsentRequestResponseSchema = z
  .looseObject({
    kind: z.literal("consent-requested"),
    workOrderId: z.uuid(),
    providerAddress: address,
    // Older servers omit the outcome. A worker can sign before being asked.
    outcome: z.string().min(1).optional(),
    requestedAt: z.iso.datetime().nullable(),
    validUntil: z.iso.datetime(),
  })
  .refine((value) => value.requestedAt !== null || value.outcome === "already-signed", {
    path: ["requestedAt"],
    message: "Only an existing signature can have no request time.",
  });
export const taskV2WithdrawalCompleteSchema = z.strictObject({
  kind: z.literal("withdrawal-complete"),
  orderId: z.uuid(),
  noCommitment: z.literal(true),
});
export const taskV2PreparedSchema = z.union([
  taskV2IntentSchema,
  taskV2OperationResponseSchema,
  taskV2WithdrawalCompleteSchema,
]);
export const taskV2SignatureResponseSchema = z.union([
  taskV2ConsentResponseSchema,
  taskV2OperationResponseSchema,
]);
export type TaskV2Action = z.infer<typeof taskV2ActionSchema>;
export type TaskV2Consent = z.infer<typeof taskV2ConsentSchema>;
export type TaskV2Operation = z.infer<typeof taskV2OperationSchema>;
export type TaskV2Plan = z.infer<typeof taskV2PlanSchema>;
export type TaskV2OperationResponse = z.infer<typeof taskV2OperationResponseSchema>;
export type TaskV2Prepared = z.infer<typeof taskV2PreparedSchema>;
export type TaskV2ConsentResponse = z.infer<typeof taskV2ConsentResponseSchema>;
export type TaskV2ConsentRequestResponse = z.infer<typeof taskV2ConsentRequestResponseSchema>;
