import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { appendReceipt, type Receipt } from "./pay/receipts.js";
import { createSupportReport } from "./support-report.js";

const temporaryDirectories: string[] = [];
const NOW = new Date("2026-09-10T08:09:10.123Z");
const SYSTEM = {
  platform: "test-os",
  release: "1.2.3",
  arch: "test-arch",
  node: "v22.0.0-test",
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("support reports", () => {
  it("writes only the newest five receipt ids locally without fetching or leaking details", async () => {
    const directory = await temporaryDirectory();
    const receiptsPath = join(directory, "receipts.jsonl");
    const reportsDirectory = join(directory, "reports");
    for (let index = 0; index < 6; index += 1) {
      await appendReceipt(receipt(index), receiptsPath);
    }
    const fetchImpl = vi.fn<typeof fetch>();

    const result = await createSupportReport({
      message: "  payment failed oddly  ",
      receiptsPath,
      reportsDirectory,
      now: NOW,
      systemInfo: SYSTEM,
      fetchImpl,
    });

    expect(result).toMatchObject({
      path: join(reportsDirectory, "2026-09-10T08-09-10-123Z.json"),
      issueUrl:
        "https://github.com/vAPI-Network/vapi-network/issues/new?template=bug.yml&title=payment%20failed%20oddly&version=0.23.0",
      report: {
        message: "payment failed oddly",
        clientVersion: "0.23.0",
        os: { platform: "test-os", release: "1.2.3", arch: "test-arch" },
        node: "v22.0.0-test",
        receiptIds: ["receipt-1", "receipt-2", "receipt-3", "receipt-4", "receipt-5"],
      },
    });
    expect(result.report).not.toHaveProperty("receiptAddresses");
    expect(fetchImpl).not.toHaveBeenCalled();

    const serialized = await readFile(result.path, "utf8");
    expect(serialized).not.toContain("0xpayer");
    expect(serialized).not.toContain("0xpayee");
    expect(serialized).not.toContain("amountAtomic");
    expect((await stat(reportsDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(result.path)).mode & 0o777).toBe(0o600);
  });

  it("keeps every report written in the same millisecond", async () => {
    const directory = await temporaryDirectory();
    const messages = ["first", "second", "third"];
    const results = await Promise.all(
      messages.map((message) =>
        createSupportReport({
          message,
          receiptsPath: join(directory, "receipts.jsonl"),
          reportsDirectory: join(directory, "reports"),
          now: NOW,
          systemInfo: SYSTEM,
        }),
      ),
    );

    expect((await readdir(join(directory, "reports"))).sort()).toEqual([
      "2026-09-10T08-09-10-123Z-2.json",
      "2026-09-10T08-09-10-123Z-3.json",
      "2026-09-10T08-09-10-123Z.json",
    ]);
    for (const [index, result] of results.entries())
      expect(JSON.parse(await readFile(result.path, "utf8"))).toMatchObject({
        message: messages[index],
      });
  });

  it("includes payer and payee metadata only when explicitly requested", async () => {
    const directory = await temporaryDirectory();
    const receiptsPath = join(directory, "receipts.jsonl");
    await appendReceipt(receipt(1), receiptsPath);

    const result = await createSupportReport({
      message: "show addresses",
      includeAddresses: true,
      receiptsPath,
      reportsDirectory: join(directory, "reports"),
      now: NOW,
      systemInfo: SYSTEM,
    });

    expect(result.report.receiptAddresses).toEqual([
      { receiptId: "receipt-1", payer: "0xpayer1", payTo: "0xpayee1" },
    ]);
    expect(await readFile(result.path, "utf8")).not.toContain("amountAtomic");
  });

  it("posts only after writing and returns non-success HTTP response codes", async () => {
    const directory = await temporaryDirectory();
    const reportsDirectory = join(directory, "reports");
    let existedWhenFetched = false;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      existedWhenFetched = (await readdir(reportsDirectory)).length === 1;
      expect(String(input)).toBe("https://registry.example/base/api/support/reports");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({ "content-type": "application/json" });
      expect(JSON.parse(String(init?.body))).toMatchObject({
        message: "the request failed",
        receiptIds: [],
      });
      return new Response(null, { status: 404 });
    });

    const result = await createSupportReport({
      message: "the request failed",
      send: true,
      reportsDirectory,
      receiptsPath: join(directory, "missing-receipts.jsonl"),
      now: NOW,
      systemInfo: SYSTEM,
      registryUrl: "https://registry.example/base/",
      fetchImpl,
    });

    expect(existedWhenFetched).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(result.responseCode).toBe(404);
  });

  it("refuses a 2,001-character upload before posting or creating the report directory", async () => {
    const directory = await temporaryDirectory();
    const reportsDirectory = join(directory, "reports");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));

    const result = await createSupportReport({
      message: "x".repeat(2_001),
      send: true,
      reportsDirectory,
      receiptsPath: join(directory, "receipts.jsonl"),
      fetchImpl,
    }).catch((error: unknown) => error);

    expect.soft(result).toBeInstanceOf(Error);
    if (result instanceof Error) expect(result.message).toMatch(/2,000.*2,001.*in parts/i);
    expect.soft(fetchImpl).not.toHaveBeenCalled();
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("refuses a 2,001-character upload before reading receipts", async () => {
    const directory = await temporaryDirectory();
    const receiptsPath = join(directory, "receipts.jsonl");
    await writeFile(receiptsPath, "invalid JSON");

    await expect(
      createSupportReport({
        message: "x".repeat(2_001),
        send: true,
        reportsDirectory: join(directory, "reports"),
        receiptsPath,
        fetchImpl: vi.fn<typeof fetch>(),
      }),
    ).rejects.toThrow(/2,000.*2,001.*in parts/i);
  });

  it.each(["", " \n "])("sends exactly 2,000 characters with padding %j", async (padding) => {
    const directory = await temporaryDirectory();
    const message = "x".repeat(2_000);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const result = await createSupportReport({
      message: padding + message + padding,
      send: true,
      reportsDirectory: join(directory, "reports"),
      receiptsPath: join(directory, "receipts.jsonl"),
      fetchImpl,
    });

    expect(result.responseCode).toBe(204);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).message).toBe(message);
  });

  it.each([
    "not JSON",
    JSON.stringify({ ok: false, reportId: "d0c74ca4-447c-4206-91d1-b567da096902" }),
    JSON.stringify({ ok: true, reportId: "invalid" }),
    JSON.stringify({
      ok: true,
      reportId: "d0c74ca4-447c-4206-91d1-b567da096902",
      extra: "x".repeat(4096),
    }),
    new ReadableStream<Uint8Array>(),
  ])("keeps a successful upload when the acknowledgement is unusable (%#)", async (body) => {
    const directory = await temporaryDirectory();
    const result = await createSupportReport({
      message: "failure",
      send: true,
      reportsDirectory: directory,
      receiptsPath: join(directory, "missing"),
      fetchImpl: async () => new Response(body, { status: 202 }),
    });
    expect(result.responseCode).toBe(202);
    expect(result.reportId).toBeUndefined();
  });

  it("still writes a 2,001-character report locally", async () => {
    const directory = await temporaryDirectory();
    const message = "x".repeat(2_001);
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await createSupportReport({
      message,
      reportsDirectory: join(directory, "reports"),
      receiptsPath: join(directory, "receipts.jsonl"),
      fetchImpl,
    });

    expect(JSON.parse(await readFile(result.path, "utf8")).message).toBe(message);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the guarded sender by default and refuses a private registry target", async () => {
    const directory = await temporaryDirectory();
    const reportsDirectory = join(directory, "reports");

    await expect(
      createSupportReport({
        message: "do not send privately",
        send: true,
        reportsDirectory,
        receiptsPath: join(directory, "missing-receipts.jsonl"),
        now: NOW,
        systemInfo: SYSTEM,
        registryUrl: "http://127.0.0.1:1",
      }),
    ).rejects.toThrow('URL hostname "127.0.0.1" is not allowed');
    expect(await readdir(reportsDirectory)).toEqual(["2026-09-10T08-09-10-123Z.json"]);
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "vapi-support-report-"));
  temporaryDirectories.push(directory);
  return directory;
}

function receipt(index: number): Receipt {
  return {
    id: `receipt-${index}`,
    timestamp: new Date(NOW.getTime() + index).toISOString(),
    resourceUrl: `https://api.example/${index}`,
    quote: {
      network: "eip155:8453",
      asset: "0xasset",
      amountAtomic: String(index + 1),
      payTo: `0xpayee${index}`,
    },
    payer: `0xpayer${index}`,
  };
}
