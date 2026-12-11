import { expect, expectTypeOf, it, vi } from "vitest";

import { tasks } from "./index.js";

// Keep this Tasks SDK test independent of CLI command imports. The distribution
// test config does not resolve every CLI-only core subpath.
vi.mock("@vapi-network/cli", () => ({}));

it("sets share visibility through the bundled Tasks surface", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`https://tasks.example/v1/work-orders/${id}`);
    expect(request.method).toBe("PATCH");
    expect(request.headers.get("Authorization")).toBe("Bearer poster-token");
    expect(request.headers.has("Idempotency-Key")).toBe(false);
    expect(await request.text()).toBe('{"share":{"public":true}}');
    return Response.json({ share: { public: false } });
  });
  const client = tasks.createTasksClient({
    baseUrl: "https://tasks.example",
    token: "poster-token",
    fetch,
  });
  await expect(client.setShare(id, { public: true })).resolves.toEqual({
    share: { public: false },
  });
  expect(fetch).toHaveBeenCalledOnce();

  type Result = Awaited<ReturnType<typeof tasks.releaseTask>>["result"]["milestone"];
  expectTypeOf<Result["share"]>().toEqualTypeOf<tasks.TaskShare | undefined>();
  expectTypeOf<Result["shareVariants"]>().toEqualTypeOf<tasks.TaskShareVariants | undefined>();
});
