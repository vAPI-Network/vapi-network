/**
 * Drop a response body without waiting. Awaiting cancel() on a body that has
 * been clone()d never settles until the other tee branch is cancelled too, so
 * callers that only want to discard the bytes must not block on it.
 */
export function discardBody(response: Response | null | undefined): void {
  void response?.body?.cancel().catch(() => undefined);
}

/** A response body grew past the byte limit its reader allows; the stream was cancelled. */
export class ResponseTooLargeError extends Error {
  readonly maximumBytes: number;

  constructor(maximumBytes: number) {
    super(`Response body exceeds ${maximumBytes} bytes.`);
    this.name = "ResponseTooLargeError";
    this.maximumBytes = maximumBytes;
  }
}

/**
 * Read a response body up to `maximumBytes`, counting bytes as they stream so
 * an oversized or endless body is cancelled instead of buffered. Returns
 * `null` when the response has no body. Past the limit it throws the error
 * `tooLarge` builds, by default a `ResponseTooLargeError`; when `signal`
 * aborts mid-read it throws the signal's reason.
 */
export async function readBoundedBytes(
  response: Response,
  maximumBytes: number,
  options: { signal?: AbortSignal | undefined; tooLarge?: (() => Error) | undefined } = {},
): Promise<Uint8Array | null> {
  if (response.body === null) return null;
  const { signal } = options;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Never await cancel(): on a clone()d body it does not settle until the
  // other tee branch is cancelled too, which would hang the caller.
  const cancel = (reason?: unknown) => void reader.cancel(reason).catch(() => undefined);
  const onAbort = () => cancel(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) onAbort();
    while (true) {
      signal?.throwIfAborted();
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      }
      signal?.throwIfAborted();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximumBytes) {
        cancel();
        throw options.tooLarge?.() ?? new ResponseTooLargeError(maximumBytes);
      }
      chunks.push(next.value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
