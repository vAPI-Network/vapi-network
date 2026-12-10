import { describe, expect, it } from "vitest";

import { ResponseTooLargeError, discardBody, readBoundedBytes } from "./http-response.js";

function streamed(chunks: Uint8Array[], onCancel?: (reason: unknown) => void): Response {
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[index++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
      cancel(reason) {
        onCancel?.(reason);
      },
    }),
  );
}

describe("readBoundedBytes", () => {
  it("joins the streamed chunks", async () => {
    const response = streamed([new Uint8Array([1, 2]), new Uint8Array([3])]);

    expect(await readBoundedBytes(response, 3)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("returns null when the response has no body", async () => {
    expect(await readBoundedBytes(new Response(null, { status: 204 }), 10)).toBeNull();
  });

  it("cancels the stream once the limit is passed", async () => {
    const cancelled: unknown[] = [];
    const endless = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(4));
        },
        cancel(reason) {
          cancelled.push(reason);
        },
      }),
    );

    const error = await readBoundedBytes(endless, 10).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ResponseTooLargeError);
    expect(error).toMatchObject({ maximumBytes: 10 });
    expect(cancelled).toHaveLength(1);
  });

  it("throws the caller's own error past the limit", async () => {
    const response = streamed([new Uint8Array(4), new Uint8Array(4)]);

    await expect(
      readBoundedBytes(response, 5, { tooLarge: () => new Error("API response too big.") }),
    ).rejects.toThrow("API response too big.");
  });

  it("stops with the signal's reason and cancels the stream when aborted mid-read", async () => {
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    const cancelled: unknown[] = [];
    const hanging = new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new Uint8Array(1));
        },
        cancel(cancelReason) {
          cancelled.push(cancelReason);
        },
      }),
    );

    const read = readBoundedBytes(hanging, 10, { signal: controller.signal });
    setTimeout(() => controller.abort(reason), 0);

    await expect(read).rejects.toBe(reason);
    expect(cancelled).toEqual([reason]);
  });

  it("does not read at all when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already gone"));

    await expect(
      readBoundedBytes(streamed([new Uint8Array(1)]), 10, { signal: controller.signal }),
    ).rejects.toThrow("already gone");
  });

  it("fails promptly past the limit on a cloned body whose other branch stays open", async () => {
    const original = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(4));
        },
      }),
    );
    const clone = original.clone();

    const outcome = await Promise.race([
      readBoundedBytes(clone, 10).then(
        () => "resolved",
        (error: unknown) => (error instanceof ResponseTooLargeError ? "too large" : "other"),
      ),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 200)),
    ]);

    expect(outcome).toBe("too large");
    discardBody(original);
  });

  it("cancels the body with the reason when the signal is already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("already gone");
    controller.abort(reason);
    const cancelled: unknown[] = [];
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(stream) {
          stream.enqueue(new Uint8Array(1));
        },
        cancel(cancelReason) {
          cancelled.push(cancelReason);
        },
      }),
    );

    await expect(readBoundedBytes(response, 10, { signal: controller.signal })).rejects.toBe(
      reason,
    );
    expect(cancelled).toEqual([reason]);
  });

  it("reports the abort reason when the stream errors as the signal aborts", async () => {
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    let fail: ((error: Error) => void) | undefined;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          fail = (error) => stream.error(error);
        },
      }),
    );

    const read = readBoundedBytes(response, 10, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fail?.(new Error("socket closed"));
    controller.abort(reason);

    await expect(read).rejects.toBe(reason);
  });
});
