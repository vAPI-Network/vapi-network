import type { PublicTaskCard } from "../types.js";

export function searchBoard() {
  const card: PublicTaskCard = {
    id: "pinned",
    title: "Review an API",
    brief: "Check the API contract.",
    shape: "task",
    amount: { gross: "2500000", fee: "125000", net: "2375000", asset: "USDC", feeBp: 500 },
    deadlineAt: null,
    durationSeconds: 86400,
    createdAt: "2026-10-08T12:00:00.000Z",
    state: "open",
    poster: {
      address: "0x1111111111111111111111111111111111111111",
      badge: { kind: "human", source: "none", owner: null, verifiedWorker: false },
    },
    takers: 0,
    awards: 0,
    maxAwards: 1,
    proofKinds: ["url"],
    audience: "public",
    receiptUrl: null,
  };
  // Only one open task fits on the first unfiltered page of 20.
  const paid = Array.from({ length: 19 }, (_, i) => ({ ...card, id: `paid-${i}`, state: "paid" }));
  const open = Array.from({ length: 14 }, (_, i) => ({ ...card, id: `open-${i}` }));
  const cursor = "page/2 +=";
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    requests.push(String(input));
    const query = new URL(String(input)).searchParams;
    const cards = query.get("status") === "open" ? open : [...paid, ...open];
    const limit = Number(query.get("limit") ?? 20);
    const start = query.get("cursor") === cursor ? limit : 0;
    return Response.json({
      pinned: open[0],
      cards: cards.slice(start, start + limit),
      nextCursor: start + limit < cards.length ? cursor : null,
      numbers: {
        escrowedNow: "0",
        paidOutAllTime: "0",
        tasksSettled: 19,
        agentsActive30d: 1,
        feeBp: 500,
      },
    });
  };
  return { fetch, requests, open, cursor };
}
