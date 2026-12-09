import { describe, expect, it } from "vitest";

import { bountySubmissionHash } from "./bounty-submission-hash.js";

const signedPayload = {
  proof: [{ label: "Result", value: "https://example.com/re\tsult", kind: "url" }],
  milestones: [
    {
      evidenceRules: { exactCommitRequired: true, acceptedInputs: ["text"] },
      escrow: { contract: `0x${"CD".repeat(20)}`, protocol: "escrow-v1" },
      budget: {
        transportOnly: "stripped by the hosted budget schema",
        amountBaseUnits: "1000000",
        asset: `eip155:84532/erc20:0x${"23".repeat(20)}`,
        network: "eip155:84532",
      },
      acceptanceCriteria: [" Documented result "],
      description: "Deliver the documented result.",
      title: " Documented result ",
      version: "work-milestone-terms-v1",
    },
  ],
  kind: "submission",
  pricingModel: "fixed",
  providerAddress: `0x${"AB".repeat(20)}`,
  workOrderId: "a0140245-cacd-4bea-b905-1d1c3368a5be",
  version: "work-proposal-v1",
};

describe("bounty submission hash parity with vAPI", () => {
  it("hashes the hosted-parsed payload, preserving signed proof bytes and sorting object keys", () => {
    // Computed by running the origin/main hosted bountySubmissionHash and its schema and
    // canonicalJson dependencies on this fixture, using viem's Keccak-256 on the UTF-8 bytes.
    // The parse strips the extra budget field, defaults the acceptance window, trims milestone
    // fields, and lowercases the addresses. The HTTPS check preserves the tab in the signed URL.
    expect(bountySubmissionHash(signedPayload)).toBe(
      "0xb3c5426a3b8c7494974cabd3d9f3dd9b916e7eb0bfcb7f93ff44d39618c1248b",
    );
    const reordered = Object.fromEntries(Object.entries(signedPayload).reverse());
    expect(bountySubmissionHash(reordered)).toBe(
      "0xb3c5426a3b8c7494974cabd3d9f3dd9b916e7eb0bfcb7f93ff44d39618c1248b",
    );
  });

  it("rejects extra top-level fields on the signed payload", () => {
    expect(() =>
      bountySubmissionHash({ ...signedPayload, submissionHash: "unexpected" }),
    ).toThrow();
  });
});
