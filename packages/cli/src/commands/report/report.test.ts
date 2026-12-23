import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertPublicUrl, createPublicFetch, getDefaultConfig } from "@vapi-network/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { runCli } from "../../cli.js";

const fakeIpLookup = async () => ["198.18.0.1"];
const post = vi.fn<typeof fetch>();
const io = {
  stdout: vi.fn<(message: string) => void>(),
  stderr: vi.fn<(message: string) => void>(),
};
let home: string;

vi.mock("@vapi-network/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vapi-network/core")>();
  return {
    ...actual,
    createPublicFetch: vi.fn((options: Parameters<typeof actual.createPublicFetch>[0]) => {
      if (!options.allowPrivateNetwork)
        return actual.createPublicFetch({ ...options, lookup: fakeIpLookup });
      return async (input: RequestInfo | URL, init?: RequestInit) => {
        await assertPublicUrl(new URL(String(input)), { ...options, lookup: fakeIpLookup });
        return post(input, init);
      };
    }),
  };
});

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "198.18.0.1", family: 4 }],
}));

vi.mock("node:https", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:https")>()),
  request: () => {
    throw new Error("Unexpected HTTPS request");
  },
}));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "vapi-cli-report-"));
  vi.stubEnv("VAPI_HOME", home);
  vi.stubEnv("VAPI_REGISTRY_URL", "https://registry.example");
  vi.stubEnv("VAPI_NO_UPDATE_CHECK", "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  post.mockReset();
  await rm(home, { recursive: true, force: true });
});

async function writeConfig(allowPrivateNetwork?: boolean) {
  const config = getDefaultConfig({});
  await writeFile(join(home, "config.json"), JSON.stringify({ ...config, allowPrivateNetwork }));
}

it("sends a report to a fake-IP host when private networking is enabled", async () => {
  await writeConfig(true);
  post.mockResolvedValue(new Response(null, { status: 204 }));

  expect(await runCli(["report", "payment failed", "--send", "--json"], io, {})).toBe(0);
  expect(createPublicFetch).toHaveBeenCalledExactlyOnceWith({ allowPrivateNetwork: true });
  expect(post).toHaveBeenCalledExactlyOnceWith(
    new URL("https://registry.example/api/support/reports"),
    expect.objectContaining({ method: "POST" }),
  );
  expect(JSON.parse(io.stdout.mock.calls[0]![0])).toMatchObject({ responseCode: 204 });
});

it.each([undefined, false])(
  "blocks a fake-IP report upload when allowPrivateNetwork is %s",
  async (allowPrivateNetwork) => {
    await writeConfig(allowPrivateNetwork);

    expect(await runCli(["report", "payment failed", "--send", "--json"], io, {})).toBe(1);
    expect(JSON.parse(io.stdout.mock.calls[0]![0])).toMatchObject({
      error: expect.stringContaining("require allowPrivateNetwork true"),
      exitCode: 1,
    });
    expect(createPublicFetch).toHaveBeenCalledExactlyOnceWith({ allowPrivateNetwork: false });
    expect(post).not.toHaveBeenCalled();
  },
);

it("labels the public issue link and writes a local report without reading config", async () => {
  await writeFile(join(home, "config.json"), "invalid JSON");

  expect(await runCli(["report", "payment failed"], io, {})).toBe(0);
  expect(io.stdout.mock.calls[0]![0]).toContain("Public GitHub issue link (message in the title)");
  expect(io.stdout.mock.calls[0]![0]).toContain("title=payment%20failed");
  expect(createPublicFetch).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it.each([
  [201, "Report sent to vAPI."],
  [400, "vAPI did not accept the report (HTTP 400)."],
])("describes HTTP %s in human output without changing the exit code", async (status, notice) => {
  await writeConfig(true);
  post.mockResolvedValue(new Response(null, { status }));

  expect(await runCli(["report", "payment failed", "--send"], io, {})).toBe(0);
  expect(io.stdout.mock.calls[0]![0]).toContain(notice);
});

it("returns the upload length error in CLI JSON without writing or posting", async () => {
  await writeConfig(true);

  expect(await runCli(["report", "x".repeat(2_001), "--send", "--json"], io, {})).toBe(1);
  expect(JSON.parse(io.stdout.mock.calls[0]![0])).toMatchObject({
    error: expect.stringMatching(/2,000.*2,001.*in parts/i),
    exitCode: 1,
  });
  expect(post).not.toHaveBeenCalled();
  await expect(readdir(home)).resolves.toEqual(["config.json"]);
});
