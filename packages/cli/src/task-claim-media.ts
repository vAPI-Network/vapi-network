import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

import {
  poolClaimMediaTask,
  TaskOperationError,
  type PoolClaimsResponse,
} from "@vapi-network/core/tasks";

const extensions = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
  ["image/heic", ".heic"],
  ["image/heif", ".heif"],
  ["image/avif", ".avif"],
  ["image/tiff", ".tiff"],
  ["video/mp4", ".mp4"],
  ["video/quicktime", ".mov"],
]);

type MediaContext = Parameters<typeof poolClaimMediaTask>[0] & { fetchImpl: typeof fetch };
type MediaIds = Parameters<typeof poolClaimMediaTask>[1];
type DownloadOptions = { out?: string; force?: boolean; directory?: string };

function isFileError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function fileExists() {
  return new TaskOperationError("media_file_exists", "The output file already exists.");
}

async function fileDigest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function downloadPoolClaimFile(
  context: MediaContext,
  ids: MediaIds,
  options: DownloadOptions,
) {
  const media = await poolClaimMediaTask(context, ids);
  const extension = extensions.get(media.mimeType.toLowerCase()) ?? ".bin";
  const path =
    options.out ?? join(options.directory ?? ".", `${media.claimId}-${media.fileId}${extension}`);
  const { mimeType: contentType, sha256, sizeBytes: bytes } = media;
  const expectedDigest = sha256?.toLowerCase();
  const result = {
    ok: true as const,
    path,
    bytes,
    contentType,
    sha256,
    sha256Verified: sha256 !== null,
  };
  const mismatch = () =>
    new TaskOperationError(
      "media_digest_mismatch",
      "The file does not match the recorded size or SHA-256 digest.",
    );

  let temporaryDirectory: string | undefined;
  try {
    if (options.directory !== undefined) await mkdir(options.directory, { recursive: true });
    if (!options.force) {
      const current = await lstat(path).catch((error: unknown) => {
        if (isFileError(error, "ENOENT")) return undefined;
        throw error;
      });
      if (current) {
        if (
          options.directory !== undefined &&
          expectedDigest &&
          current.isFile() &&
          current.size === bytes &&
          (await fileDigest(path)) === expectedDigest
        )
          return result;
        throw fileExists();
      }
    }

    temporaryDirectory = await mkdtemp(join(dirname(path), ".vapi-evidence-"));
    const partial = join(temporaryDirectory, "download");
    // Signed links carry their own authorization. Never forward the Tasks bearer or follow redirects.
    const signal = AbortSignal.timeout(60_000);
    const response = await context.fetchImpl(media.downloadUrl, {
      method: "GET",
      redirect: "manual",
      signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new TaskOperationError(
        "media_download_failed",
        `Could not download the file (HTTP ${response.status}).`,
      );
    }
    const hash = createHash("sha256");
    let received = 0;
    await pipeline(
      response.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          received += chunk.byteLength;
          if (received > bytes) throw mismatch();
          if (expectedDigest) hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(partial),
      { signal },
    );
    if (received !== bytes || (expectedDigest && hash.digest("hex") !== expectedDigest))
      throw mismatch();

    if (options.force) await rename(partial, path);
    else await link(partial, path);
    return result;
  } catch (error) {
    if (error instanceof TaskOperationError) throw error;
    if (isFileError(error, "EEXIST")) throw fileExists();
    throw new TaskOperationError("media_download_failed", "Could not download or save the file.");
  } finally {
    if (temporaryDirectory !== undefined)
      await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export async function downloadPoolClaims(
  context: MediaContext,
  listing: PoolClaimsResponse,
  directory: string,
) {
  type Download = {
    claimId: string;
    fileId: string;
    path: string | null;
    ok: boolean;
    error?: { code: string; message: string };
  };
  const downloads: Download[] = [];
  for (const { claimId, media } of listing.claims) {
    for (const { fileId } of media ?? []) {
      try {
        const { path } = await downloadPoolClaimFile(
          context,
          { workOrderId: listing.workOrderId, claimId, fileId },
          { directory },
        );
        downloads.push({ claimId, fileId, path, ok: true });
      } catch (error) {
        downloads.push({
          claimId,
          fileId,
          path: null,
          ok: false,
          error:
            error instanceof TaskOperationError
              ? { code: error.code, message: error.message }
              : { code: "media_download_failed", message: "Could not download or save the file." },
        });
      }
    }
  }
  return downloads;
}
