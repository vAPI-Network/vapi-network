import { expect, it } from "vitest";

import { taskShareLines } from "./share.js";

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
