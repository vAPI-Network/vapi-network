import { expect, it } from "vitest";

import { releaseTaskShare, taskShareLines } from "./share.js";

const share = {
  text: "Just got paid 5 USDC.\nFake second line\u001b[2J\u202e",
  imageUrl: "https://tasks.example/receipt/og.png",
  receiptUrl: "https://TASKS.example/receipt",
  role: "worker" as const,
};

it("escapes terminal controls, bidi characters and fake second lines", () => {
  expect(taskShareLines(share)).toEqual([
    String.raw`Just got paid 5 USDC.\nFake second line\u001b[2J\u202e`,
    "https://tasks.example/receipt",
  ]);
});

it.each([
  "http://tasks.example/receipt",
  "javascript:alert(1)",
  "https://user:secret@tasks.example",
])("omits the card for an unsafe receipt URL %s", (receiptUrl) => {
  expect(taskShareLines({ ...share, receiptUrl })).toEqual([]);
});

it("omits an absent card", () => {
  expect(taskShareLines(undefined)).toEqual([]);
});

const orderId = "11111111-1111-4111-8111-111111111111";
const operation = { orderId };
const view = { workOrder: { id: orderId, milestones: [{ share }] } };

it.each([
  { name: "no work order", fresh: {}, index: 0 },
  { name: "no lifecycle or milestones", fresh: { workOrder: { id: orderId } }, index: 0 },
  {
    name: "wrong types",
    fresh: {
      workOrder: { id: orderId, milestones: [{ share: true, shareVariants: 42 }] },
      lifecycle: { shape: "task", milestones: { 0: { share } } },
    },
    index: 0,
  },
  { name: "index out of range", fresh: view, index: 1 },
  { name: "different order", fresh: { workOrder: { ...view.workOrder, id: "other" } }, index: 0 },
  {
    name: "different milestone order",
    fresh: { workOrder: { id: orderId, milestones: [{ workOrderId: "other", share }] } },
    index: 0,
  },
  {
    name: "different milestone ordinal",
    fresh: { workOrder: { id: orderId, milestones: [{ ordinal: 2, share }] } },
    index: 0,
  },
])("omits release share fields with $name", ({ fresh, index }) => {
  expect(releaseTaskShare(operation, fresh, orderId, index)).toEqual({});
});

it("reads the same milestone index from the private order or a partial lifecycle view", () => {
  const milestones = [{}, { ordinal: 2, workOrderId: orderId, share }];
  expect(
    releaseTaskShare(operation, { workOrder: { id: orderId, milestones } }, orderId, 1),
  ).toEqual({ share });
  expect(
    releaseTaskShare(operation, { lifecycle: { shape: "task", milestones } }, orderId, 1),
  ).toEqual({ share });
});

it("reads private release cards by ordinal when milestones are reversed", () => {
  const second = { ...share, text: "Second milestone paid." };
  const milestones = [
    { ordinal: 2, workOrderId: orderId, share: second },
    { ordinal: 1, workOrderId: orderId, share },
  ];
  const fresh = { workOrder: { id: orderId, milestones } };
  expect(releaseTaskShare(operation, fresh, orderId, 0)).toEqual({ share });
  expect(releaseTaskShare(operation, fresh, orderId, 1)).toEqual({ share: second });
});

it("prefers a matching ordinal over an unnumbered position and skips a foreign order", () => {
  const second = { ...share, text: "Second milestone paid." };
  const milestones = [
    { share: second },
    { workOrderId: orderId, share: second },
    { ordinal: 1, workOrderId: "other", share: second },
    { ordinal: 1, share },
  ];
  const fresh = { workOrder: { id: orderId, milestones } };
  expect(releaseTaskShare(operation, fresh, orderId, 0)).toEqual({ share });
  expect(releaseTaskShare(operation, fresh, orderId, 1)).toEqual({ share: second });
});

it("handles odd private milestone views without throwing", () => {
  const throwing = {
    get ordinal() {
      throw new Error("Unavailable");
    },
  };
  for (const milestones of [false, { 0: { share } }, [null, 42], [throwing]]) {
    const fresh = { workOrder: { id: orderId, milestones } };
    expect(releaseTaskShare(operation, fresh, orderId, 0)).toEqual({});
  }
  const duplicate = { ...share, text: "Duplicate milestone." };
  const milestones = [null, { ordinal: 1, share }, { ordinal: 1, share: duplicate }];
  const fresh = { workOrder: { id: orderId, milestones } };
  expect(releaseTaskShare(operation, fresh, orderId, 0)).toEqual({ share });
});

it("keeps valid operation fields when the read is missing or malformed", () => {
  expect(releaseTaskShare({ ...operation, milestone: { share } }, null, orderId, 0)).toEqual({
    share,
  });
  expect(releaseTaskShare({ ...operation, milestone: { share: true } }, view, orderId, 0)).toEqual({
    share,
  });
});
