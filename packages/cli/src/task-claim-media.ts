import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rename, rm, type FileHandle } from "node:fs/promises";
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

async function verifyExistingFile(path: string, bytes: number, expectedDigest?: string) {
  try {
    if (!expectedDigest) {
      await lstat(path);
      throw fileExists();
    }
    const noFollow = constants.O_NOFOLLOW ?? 0;
    // Without O_NOFOLLOW (Windows), the name must be a regular file before opening, and the
    // opened handle must be that same file.
    const before = noFollow ? undefined : await lstat(path);
    if (before && !before.isFile()) throw fileExists();

    // Nonblocking open also lets fstat reject a FIFO without waiting for a writer.
    const handle = await open(path, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
    try {
      const file = await handle.stat();
      if (
        !file.isFile() ||
        file.size !== bytes ||
        (before && (before.dev !== file.dev || before.ino !== file.ino))
      )
        throw fileExists();
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest("hex") !== expectedDigest) throw fileExists();

      // The name must still refer to the regular file that was hashed.
      const named = await lstat(path);
      if (named.isFile() && named.dev === file.dev && named.ino === file.ino) return true;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isFileError(error, "ENOENT")) return false;
    if (!isFileError(error, "ELOOP")) throw error;
  }
  throw fileExists();
}

function insecureMediaLink() {
  return new TaskOperationError(
    "pool_claim_media_insecure",
    "Pool claim media links must use HTTPS.",
  );
}

export async function downloadPoolClaimFile(
  context: MediaContext,
  ids: MediaIds,
  options: DownloadOptions,
) {
  const media = await poolClaimMediaTask(context, ids);
  if (URL.parse(media.downloadUrl)?.protocol !== "https:") throw insecureMediaLink();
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
    if (
      !options.force &&
      (await verifyExistingFile(
        path,
        bytes,
        options.directory === undefined ? undefined : expectedDigest,
      ))
    )
      return result;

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
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        const redirect = URL.parse(location, media.downloadUrl);
        if (redirect && redirect.protocol !== "https:") throw insecureMediaLink();
      }
      throw new TaskOperationError(
        "media_download_failed",
        `Could not download the file (HTTP ${response.status}).`,
      );
    }
    const hash = createHash("sha256");
    let received = 0;
    let temporaryFile: FileHandle | undefined;
    try {
      temporaryFile = await open(partial, "wx", 0o600);
      await temporaryFile.chmod(0o600);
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
        temporaryFile.createWriteStream(),
        { signal },
      );
    } catch (error) {
      await response.body.cancel().catch(() => undefined);
      throw error;
    } finally {
      await temporaryFile?.close();
    }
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
  } & (
    { path: string; ok: true } | { path: null; ok: false; error: { code: string; message: string } }
  );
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
