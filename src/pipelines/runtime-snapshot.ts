import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Marks functions exported by a hot runtime bundle with the helper entry path they came from. */
export const hotRuntimeModuleSource = Symbol.for("wingmen.pipeline.hotRuntimeModuleSource");

const SNAPSHOT_PREFIX = ".wingmen-hot-";
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
let snapshotSequence = 0;

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isRuntimeSnapshotName(name: string): boolean {
  return name.startsWith(SNAPSHOT_PREFIX);
}

/**
 * Snapshot files sit beside their source so import.meta, relative imports and package
 * resolution are unchanged. Bun keeps every imported URL for the life of the process,
 * so callers create one only when content changes or a failed load is retried.
 */
export function runtimeSnapshotPath(sourcePath: string, contentHash: string): string {
  snapshotSequence += 1;
  return join(
    dirname(sourcePath),
    `${SNAPSHOT_PREFIX}${basename(sourcePath)}-${contentHash.slice(0, 16)}-${process.pid}-${snapshotSequence}.mjs`,
  );
}

/** Content fingerprint for a set of files; missing files contribute their error code. */
export async function fingerprintFiles(paths: readonly string[]): Promise<string> {
  const hash = createHash("sha256");
  for (const path of [...new Set(paths)].sort()) {
    hash.update(path).update("\0");
    try {
      hash.update(await readFile(path));
    } catch (error) {
      hash.update(`missing:${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Backoff before an unchanged failed module is evaluated again under a new identity. */
export function runtimeRetryDelayMs(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

export function hotRuntimeSourcesOf(value: unknown): string[] {
  const sources = new Set<string>();
  const visit = (candidate: unknown, depth: number) => {
    if (!candidate || (typeof candidate !== "object" && typeof candidate !== "function") || depth > 4) return;
    const source = (candidate as Record<symbol, unknown>)[hotRuntimeModuleSource];
    if (typeof source === "string") sources.add(source);
    if (candidate instanceof Error) visit(candidate.cause, depth + 1);
  };
  if (value && typeof value === "object" && !(value instanceof Error)) {
    for (const exported of Object.values(value)) visit(exported, 0);
  } else {
    visit(value, 0);
  }
  return [...sources];
}
