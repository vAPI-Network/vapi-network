// SPDX-License-Identifier: Apache-2.0
// Signed payload and hash mirrored from vapi-app tasks/shared/bounty-submission-hash.ts,
// tasks/shared/proof-spec.ts and tasks/client/domain/order-view.ts.
import { keccak256, toBytes, verifyMessage, type Address, type Hex } from "viem";
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import { TaskInputError, TaskOperationError } from "./operation-support.js";
import { proposalSigningPayloadSchema, type GetOrderResponse } from "./types.js";
import { taskV2ProofSchema } from "./v2-write.js";

const label = z
  .string()
  .max(200)
  .refine((value) => value.trim().length > 0 && value === value.trim())
  .optional();
const legacyProof = z
  .array(
    z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("url"),
        // Validate the URL without normalizing its signed bytes.
        value: z
          .string()
          .refine(
            (value) =>
              value === value.trim() && z.url({ protocol: /^https$/ }).safeParse(value).success,
          ),
        label,
      }),
      z.strictObject({ kind: z.literal("file"), value: z.string().regex(/^[0-9a-f]{64}$/), label }),
    ]),
  )
  .min(1)
  .max(20)
  .refine((proof) => {
    const lineText = (value: string) => JSON.stringify(value).slice(1, -1);
    const note = proof
      .map(
        (item) =>
          `- ${item.kind}: ${lineText(item.value)}${item.label ? ` (${lineText(item.label)})` : ""}`,
      )
      .join("\n");
    return note.length <= 32_000 - 8_000 - 2;
  });

const workProposalPayloadSchema = z
  .strictObject({
    ...proposalSigningPayloadSchema.shape,
    kind: z.enum(["proposal", "submission", "claim"]).optional(),
    inviteCode: z
      .string()
      .regex(/^[A-Z2-7]{8}$/u)
      .optional(),
    proof: z.union([legacyProof, taskV2ProofSchema]).optional(),
  })
  .refine((payload) => {
    if (payload.kind === "claim") return payload.proof !== undefined;
    if (payload.inviteCode !== undefined) return false;
    return payload.kind === "submission"
      ? legacyProof.safeParse(payload.proof).success
      : payload.proof === undefined;
  }, "Invalid signed proposal, submission or claim payload");

export function bountySubmissionHash(signedPayload: unknown): Hex {
  return keccak256(toBytes(canonicalJson(workProposalPayloadSchema.parse(signedPayload))));
}

/** Resolve the wallet's own signed entry from the authenticated order, before trusting a plan. */
export async function signedBountyEntry(
  view: GetOrderResponse,
  orderId: string,
  entrant: Address,
  proposalId?: string,
) {
  const { workOrder } = view;
  if (workOrder.id !== orderId || workOrder.version !== "work-order-view-v1")
    throw new TaskInputError(
      "A private view of the requested task is required to commit an entry.",
    );
  if (workOrder.terms?.shape !== "bounty")
    throw new TaskOperationError(
      "v2_plan_mismatch",
      "Only a verified bounty accepts entry commitments.",
    );
  const wallet = entrant.toLowerCase();
  const matches = workOrder.proposals.filter(
    (proposal) =>
      (proposalId === undefined || proposal.id === proposalId) &&
      proposal.workOrderId === orderId &&
      proposal.providerAddress.toLowerCase() === wallet &&
      proposal.state === "pending" &&
      proposal.signedPayload.kind === "submission" &&
      proposal.signedPayload.workOrderId === orderId &&
      proposal.signedPayload.providerAddress.toLowerCase() === wallet,
  );
  const proposal = matches[0];
  if (matches.length !== 1 || !proposal)
    throw new TaskInputError(
      proposalId === undefined
        ? "Supply proposalId when a single active submission cannot be selected."
        : "The selected proposal is not an active submission from the acting wallet for this task.",
    );
  const parsed = workProposalPayloadSchema.safeParse(proposal.signedPayload);
  const verified =
    parsed.success &&
    (await verifyMessage({
      address: entrant,
      message: canonicalJson(parsed.data),
      signature: proposal.signature as Hex,
    }).catch(() => false));
  if (!verified)
    throw new TaskOperationError(
      "v2_plan_mismatch",
      "The stored bounty entry's signature could not be verified for the acting wallet.",
    );
  return { proposalId: proposal.id, expectedSubmissionHash: bountySubmissionHash(parsed.data) };
}
