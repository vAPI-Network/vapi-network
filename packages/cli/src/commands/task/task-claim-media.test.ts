import { createHash } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTasksClient } from "@vapi-network/core/tasks";
import { afterEach, expect, it, vi } from "vitest";

import { downloadPoolClaimFile } from "./task-claim-media.js";

vi.mock("node:fs/promises", { spy: true });

const ids = {
  workOrderId: "11111111-1111-4111-8111-111111111111",
  claimId: "22222222-2222-4222-8222-222222222222",
  fileId: "33333333-3333-4333-8333-333333333333",
};
const evidence = "recorded evidence";
const media = {
  ...ids,
  downloadUrl: "https://storage.example/fresh",
  expiresInSeconds: 60,
  mimeType: "image/png",
  sizeBytes: Buffer.byteLength(evidence),
  sha256: createHash("sha256").update(evidence).digest("hex"),
};
const directories: string[] = [];

afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(
    directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

it.skipIf(!constants.O_NOFOLLOW).each(["before", "after"])(
  "refuses a symlink substituted %s opening existing evidence",
  async (when) => {
    const dir = await fs.mkdtemp(join(tmpdir(), "vapi-evidence-test-"));
    directories.push(dir);
    const review = join(dir, "review");
    await fs.mkdir(review);
    const path = join(review, `${ids.claimId}-${ids.fileId}.png`);
    const target = join(dir, "outside.png");
    await fs.writeFile(path, evidence);
    await fs.writeFile(target, evidence);
    let substituted = false;
    const substitute = async () => {
      if (substituted) return;
      await fs.unlink(path);
      await fs.symlink(target, path);
      substituted = true;
    };
    const actual = await vi.importActual<typeof fs>("node:fs/promises");
    vi.mocked(fs.lstat).mockImplementationOnce(async (name) => {
      const stats = await actual.lstat(name);
      await substitute();
      return stats;
    });
    vi.mocked(fs.open).mockImplementationOnce(async (name, flags, mode) => {
      if (when === "before") await substitute();
      const handle = await actual.open(name, flags, mode);
      if (when === "after") await substitute();
      return handle;
    });
    const fetchImpl = vi.fn<typeof fetch>();
    const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: fetchImpl });
    client.poolClaimMedia = async () => media;
    const result = downloadPoolClaimFile({ client, signInHint: "", fetchImpl }, ids, {
      directory: review,
    });
    await expect(result).rejects.toMatchObject({ code: "media_file_exists" });
    expect(fs.open).toHaveBeenCalledOnce();
    const flags = vi.mocked(fs.open).mock.calls[0]?.[1];
    expect(Number(flags) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    expect(await fs.readlink(path)).toBe(target);
    expect(await fs.readdir(review)).toEqual([`${ids.claimId}-${ids.fileId}.png`]);
    expect(fetchImpl).not.toHaveBeenCalled();
  },
);

it("refuses an insecure signed link supplied by a Tasks client adapter", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "vapi-evidence-test-"));
  directories.push(dir);
  const fetchImpl = vi.fn<typeof fetch>();
  const client = createTasksClient({ baseUrl: "https://tasks.example", fetch: fetchImpl });
  client.poolClaimMedia = async () => ({ ...media, downloadUrl: "http://storage.example/fresh" });
  await expect(
    downloadPoolClaimFile({ client, signInHint: "", fetchImpl }, ids, {
      directory: join(dir, "review"),
    }),
  ).rejects.toMatchObject({ code: "pool_claim_media_insecure" });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await fs.readdir(dir)).toEqual([]);
});
