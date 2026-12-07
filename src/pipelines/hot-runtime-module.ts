import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runtimeFunctionHash } from "./pipeline-function-pins";
import {
  fingerprintFiles,
  hotRuntimeModuleSource,
  runtimeRetryDelayMs,
  runtimeSnapshotPath,
  sha256Hex,
} from "./runtime-snapshot";

type HotModule = Record<string, unknown>;

interface HotRuntimeBuild {
  /** Absolute files the bundler read for this entry (its exact local helper graph). */
  inputs: string[];
  /** Content fingerprint of `inputs` when the bundle was produced. */
  fingerprint: string;
  bundleHash: string | null;
  module: HotModule | null;
  error: unknown;
  attempts: number;
  retryAt: number;
}

const builds = new Map<string, HotRuntimeBuild>();
const inflight = new Map<string, Promise<HotModule>>();

/**
 * Opt-in reload for a runtime function's local helper graph, excluding packages. The loaded
 * bundle is reused until a file in its bundler input graph changes; a change rebuilds and
 * imports a new snapshot. Bun keeps each imported version for the process lifetime.
 */
export async function importHotRuntimeModule<T>(source: URL): Promise<T> {
  const path = fileURLToPath(source);
  let pending = inflight.get(path);
  if (!pending) {
    pending = loadHotRuntimeModule(path).finally(() => inflight.delete(path));
    inflight.set(path, pending);
  }
  return await pending as T;
}

/** Fingerprint of the helper graph as currently on disk, or null when never loaded. */
export async function currentHotRuntimeFingerprint(path: string): Promise<string | null> {
  const build = builds.get(path);
  return build ? await fingerprintFiles(build.inputs) : null;
}

/** Fingerprint of the helper graph the cached bundle (or failed attempt) was built from. */
export function loadedHotRuntimeFingerprint(path: string): string | null {
  return builds.get(path)?.fingerprint ?? null;
}

async function loadHotRuntimeModule(path: string): Promise<HotModule> {
  const previous = builds.get(path);
  if (previous && await fingerprintFiles(previous.inputs) === previous.fingerprint) {
    if (previous.module) return previous.module;
    if (Date.now() < previous.retryAt) throw previous.error;
  }
  const knownInputs = previous?.inputs ?? [path];
  const before = await fingerprintFiles(knownInputs);
  let inputs = knownInputs;
  let bundleHash: string | null = null;
  try {
    const build = await Bun.build({ entrypoints: [path], target: "bun", packages: "external", metafile: true });
    inputs = metafileInputs(build.metafile) ?? knownInputs;
    if (!build.success) throw new Error(`Runtime helper bundle failed: ${build.logs.map(String).join("; ")}`);
    const output = build.outputs[0];
    if (!output) throw new Error("Runtime helper bundle produced no module");
    const text = await output.text();
    bundleHash = sha256Hex(text);
    const fingerprint = await builtFingerprint(knownInputs, before, inputs);
    const module = previous?.module && previous.bundleHash === bundleHash
      ? previous.module
      : await importBundle(path, text, bundleHash);
    builds.set(path, { inputs, fingerprint, bundleHash, module, error: null, attempts: 0, retryAt: 0 });
    return module;
  } catch (error) {
    inputs = [...new Set([...inputs, ...buildErrorFiles(error)])];
    const attempts = (previous && !previous.module ? previous.attempts : 0) + 1;
    const tagged = tagHotRuntimeError(error, path);
    // Never fall back to the previous bundle: changed helpers must not run stale code silently.
    builds.set(path, {
      inputs,
      fingerprint: await fingerprintFiles(inputs),
      bundleHash,
      module: null,
      error: tagged,
      attempts,
      retryAt: Date.now() + runtimeRetryDelayMs(attempts),
    });
    throw tagged;
  }
}

async function importBundle(path: string, text: string, bundleHash: string): Promise<HotModule> {
  const snapshot = runtimeSnapshotPath(path, bundleHash);
  try {
    await writeFile(snapshot, text, { flag: "wx" });
    const module = await import(pathToFileURL(snapshot).href) as HotModule;
    for (const value of Object.values(module)) {
      if (typeof value !== "function") continue;
      Object.defineProperty(value, runtimeFunctionHash, { value: bundleHash });
      Object.defineProperty(value, hotRuntimeModuleSource, { value: path });
    }
    return module;
  } finally {
    await unlink(snapshot).catch(() => undefined);
  }
}

/** If a known input changed while bundling, record an unmatched fingerprint so the next load rebuilds. */
async function builtFingerprint(knownInputs: string[], before: string, inputs: string[]): Promise<string> {
  const fingerprint = await fingerprintFiles(inputs);
  return await fingerprintFiles(knownInputs) === before ? fingerprint : `unstable:${randomUUID()}`;
}

function metafileInputs(metafile: unknown): string[] | null {
  const inputs = (metafile as { inputs?: Record<string, unknown> } | undefined)?.inputs;
  if (!inputs) return null;
  const paths = Object.keys(inputs).map((input) => isAbsolute(input) ? input : resolve(process.cwd(), input));
  return paths.length > 0 ? paths : null;
}

function buildErrorFiles(error: unknown): string[] {
  const errors = error instanceof AggregateError ? error.errors : [];
  return errors
    .map((entry) => (entry as { position?: { file?: unknown } } | null)?.position?.file)
    .filter((file): file is string => typeof file === "string" && isAbsolute(file));
}

function tagHotRuntimeError(error: unknown, path: string): Error {
  const tagged = error instanceof Error ? error : new Error(String(error));
  if (!Object.prototype.hasOwnProperty.call(tagged, hotRuntimeModuleSource)) {
    Object.defineProperty(tagged, hotRuntimeModuleSource, { value: path, configurable: true });
  }
  return tagged;
}
