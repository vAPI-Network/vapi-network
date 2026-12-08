/** Recorded wire examples from vapi-app PR #468 tests and Tasks v2 deck §T32.
 * No live credentials, chain, or services are used by these fixtures.
 */
export const V2_TASK_ID = "11111111-1111-4111-8111-111111111111";
export const v2Terms = {
  shape: "task",
  checkin: "24h",
  proofSpec: { items: [{ preset: "link", mustContain: "vAPI" }], anyOf: false },
  milestones: [
    {
      index: 1,
      amountBaseUnits: "30000000",
      acceptance: "Shortlist approved",
      deadlineAt: "2026-10-11T12:00:00.000Z",
    },
    {
      index: 2,
      amountBaseUnits: "70000000",
      acceptance: "Intros completed",
      deadlineAt: "2026-10-15T12:00:00.000Z",
    },
  ],
} as const;
export const v2Lifecycle = {
  shape: "task",
  state: "Active",
  substate: "Stalled",
  milestones: [
    {
      id: "22222222-2222-4222-8222-222222222222",
      status: "pending",
      amountBaseUnits: "30000000",
      dueAt: "2026-10-11T12:00:00.000Z",
    },
  ],
} as const;
export const v2NextAction = { action: "checkin", dueAt: "2026-10-08T11:00:00.000Z" } as const;
export const v2Pending = {
  pendingActions: [
    {
      orderId: V2_TASK_ID,
      title: "Build a page",
      role: "worker",
      action: "deliver",
      clientVerb: "deliver",
      amountBaseUnits: "30000000",
      dueAt: "2026-10-11T12:00:00.000Z",
      deepLink: `/orders/${V2_TASK_ID}`,
    },
  ],
} as const;
export const v2Checkins = {
  entries: [
    {
      status: "on-track",
      note: "Shortlist ready",
      at: "2026-10-08T12:00:00.000Z",
      byAddress: "0x1111111111111111111111111111111111111111",
    },
  ],
  nextDueAt: "2026-10-09T12:00:00.000Z",
} as const;
export const v2Events = [
  {
    type: "task.checkin",
    payload: { taskId: V2_TASK_ID, status: "on-track", note: "Shortlist ready" },
  },
  { type: "task.stalled", payload: { taskId: V2_TASK_ID, reason: "missed-checkin" } },
  { type: "task.claimed", payload: { taskId: V2_TASK_ID, submissionCount: 1 } },
  {
    type: "task.judging",
    payload: { taskId: V2_TASK_ID, submissionCount: 3, choiceDeadline: "2026-10-15T12:00:00.000Z" },
  },
  {
    type: "task.milestone",
    payload: { taskId: V2_TASK_ID, milestoneId: "22222222-2222-4222-8222-222222222222" },
  },
  {
    type: "task.released",
    payload: { taskId: V2_TASK_ID, milestoneId: "22222222-2222-4222-8222-222222222222" },
  },
] as const;
export const v2FundingUnavailable = {
  error: "funding_requires_accepted_scope",
  next: "award a worker, sign the scope, let the worker create the escrow, then call tasks.fund",
} as const;

/** An open pool that admits any wallet holding a live vAPI ID, as vapi-app v3.68.0 serves it. */
export const v2PoolVapiIdTerms = {
  shape: "pool",
  proofSpec: { items: [{ preset: "text", label: "Phantom username" }], anyOf: false },
  pool: {
    rewardPerClaimBaseUnits: "500000",
    budgetBaseUnits: "500000000",
    gate: "open",
    verifier: "poster",
    openCheck: "vapi-id",
  },
} as const;
export const v2PoolLifecycle = { shape: "pool", state: "Open" } as const;
/** GET /v1/work-orders/:id/pool/claims for the poster: one paid claim and one waiting. */
export const v2PoolClaims = {
  workOrderId: V2_TASK_ID,
  claims: [
    {
      claimId: "33333333-3333-4333-8333-333333333333",
      claimedAt: null,
      claimant: "0x2222222222222222222222222222222222222222",
      proof: [{ preset: "text", value: "phantom_alice" }],
      checker: { status: "paid" },
      confirmedPayout: {
        worker: "0x2222222222222222222222222222222222222222",
        gross: "500000",
        fee: "0",
        net: "500000",
        txHash: `0x${"ab".repeat(32)}`,
        logIndex: 3,
      },
      media: [],
    },
    {
      claimId: "44444444-4444-4444-8444-444444444444",
      claimedAt: null,
      claimant: "0x3333333333333333333333333333333333333333",
      proof: [{ preset: "text", value: "phantom_bob" }],
      checker: { status: "queued" },
      confirmedPayout: null,
      media: [],
    },
  ],
} as const;

const poolImageId = "55555555-5555-4555-8555-555555555555";
export const v2PoolImageClaims = {
  workOrderId: V2_TASK_ID,
  claims: [
    {
      ...v2PoolClaims.claims[1],
      proof: [{ preset: "media", value: poolImageId }],
      media: [
        {
          fileId: poolImageId,
          downloadUrl: "https://example.com/image.jpg",
          expiresInSeconds: 300,
        },
      ],
    },
  ],
};
