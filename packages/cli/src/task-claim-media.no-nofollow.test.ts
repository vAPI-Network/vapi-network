import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTasksClient } from "@vapi-network/core/tasks";
import { afterEach, expect, it, vi } from "vitest";

import { downloadPoolClaimFile } from "./task-claim-media.js";

// Platforms such as Windows have no O_NOFOLLOW.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, constants: { ...actual.constants, O_NOFOLLOW: 0 } };
});

const ids = {
  workOrderId: "11111111-1111-4111-8111-111111111111",
  claimId: "22222222-2222-4222-8222-222222222222",
  fileId: "33333333-3333-4333-8333-333333333333",
};
const evidence = "recorded evidence";
const sha256 = createHash("sha256").update(evidence).digest("hex");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function setup() {
  const dir = await fs.mkdtemp(join(tmpdir(), "vapi-evidence-nofollow-"));
  directories.push(dir);
  const fetchImpl = vi.fn<typeof fetch>();
  const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: fetchImpl });
  client.poolClaimMedia = async () => ({
    ...ids,
    downloadUrl: "https://storage.example/fresh",
    expiresInSeconds: 60,
    mimeType: "image/png",
    sizeBytes: Buffer.byteLength(evidence),
    sha256,
  });
  return { dir, fetchImpl, context: { client, signInHint: "", fetchImpl } };
}

it("skips matching existing evidence without O_NOFOLLOW", async () => {
  const { dir, fetchImpl, context } = await setup();
  const path = join(dir, `${ids.claimId}-${ids.fileId}.png`);
  await fs.writeFile(path, evidence);
  await expect(downloadPoolClaimFile(context, ids, { directory: dir })).resolves.toMatchObject({
    path,
    sha256Verified: true,
  });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("refuses an existing symlink without O_NOFOLLOW", async () => {
  const { dir, context } = await setup();
  const target = join(dir, "elsewhere.png");
  await fs.writeFile(target, evidence);
  await fs.symlink(target, join(dir, `${ids.claimId}-${ids.fileId}.png`));
  await expect(downloadPoolClaimFile(context, ids, { directory: dir })).rejects.toMatchObject({
    code: "media_file_exists",
  });
});
