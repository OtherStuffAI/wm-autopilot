import { existsSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { currentHotRuntimeFingerprint, loadedHotRuntimeFingerprint } from "./hot-runtime-module";
import { hotRuntimeSourcesOf, runtimeRetryDelayMs, runtimeSnapshotPath, sha256Hex } from "./runtime-snapshot";

export type FunctionModuleExports = Record<string, unknown>;
export type FunctionModuleResult = { module: FunctionModuleExports } | { error: Error };

interface CachedFunctionModule {
  sourceDigest: string;
  /** Hot runtime helper entry path -> helper graph fingerprint the module was evaluated with. */
  hotDependencies: Map<string, string>;
  module: FunctionModuleExports | null;
  error: Error | null;
  attempts: number;
  retryAt: number;
  generation: number;
}

interface SnapshotPlan {
  path: string;
  source: string;
  sourceDigest: string;
  attempts: number;
  key: string;
  generation: number;
  settle: (result: FunctionModuleResult) => void;
}

type Plan = { result: FunctionModuleResult } | { waitFor: Promise<FunctionModuleResult> } | SnapshotPlan;

const cache = new Map<string, CachedFunctionModule>();
const inflight = new Map<string, Promise<FunctionModuleResult>>();
const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), js: new Bun.Transpiler({ loader: "js" }) };
const stats = { snapshotImports: 0, reused: 0 };
let generation = 0;

/**
 * Loads pipeline function modules from one directory. An unchanged source whose hot runtime
 * helper graph is also unchanged reuses its evaluated module, so repeated registry loads add
 * no module identities. Changed or retried modules get a fresh snapshot; snapshots for the
 * batch are written before importing so Bun refreshes its listing of a populated directory
 * about once per batch instead of once per module.
 */
export async function importFunctionModules(
  directory: string,
  files: ReadonlyArray<{ path: string; source: string }>,
): Promise<Map<string, FunctionModuleResult>> {
  const results = new Map<string, FunctionModuleResult>();
  const batch: SnapshotPlan[] = [];
  const waits: Promise<void>[] = [];
  for (const file of files) {
    const plan = await planFunctionModule(file.path, file.source);
    if ("result" in plan) results.set(file.path, plan.result);
    else if ("waitFor" in plan) waits.push(plan.waitFor.then((result) => { results.set(file.path, result); }));
    else batch.push(plan);
  }
  await importSnapshotBatch(batch, results);
  await Promise.all(waits);
  pruneDirectory(directory, new Set(files.map((file) => file.path)));
  return results;
}

export function functionModuleCacheStats(): { entries: number; snapshotImports: number; reused: number } {
  return { entries: cache.size, ...stats };
}

async function planFunctionModule(path: string, source: string): Promise<Plan> {
  const sourceDigest = sha256Hex(source);
  const cached = cache.get(path);
  const currentDependencies = await currentFingerprints(cached?.hotDependencies);
  const unchanged = cached?.sourceDigest === sourceDigest
    && [...cached.hotDependencies].every(([dependency, fingerprint]) => currentDependencies.get(dependency) === fingerprint);
  if (cached && unchanged && cached.module) {
    stats.reused += 1;
    return { result: { module: cached.module } };
  }
  if (cached && unchanged && cached.error && Date.now() < cached.retryAt) return { result: { error: cached.error } };
  const attempts = cached && unchanged ? cached.attempts : 0;
  const dependencyKey = [...currentDependencies].sort().map(([dependency, fingerprint]) => `${dependency}=${fingerprint}`).join("\0");
  const key = `${path}\0${sourceDigest}\0${dependencyKey}\0${attempts}`;
  const running = inflight.get(key);
  if (running) return { waitFor: running };
  let settle!: (result: FunctionModuleResult) => void;
  inflight.set(key, new Promise<FunctionModuleResult>((resolve) => { settle = resolve; }));
  generation += 1;
  return { path, source, sourceDigest, attempts, key, generation, settle };
}

async function currentFingerprints(dependencies: Map<string, string> | undefined): Promise<Map<string, string>> {
  const current = new Map<string, string>();
  for (const dependency of dependencies?.keys() ?? []) {
    current.set(dependency, await currentHotRuntimeFingerprint(dependency) ?? "unloaded");
  }
  return current;
}

async function importSnapshotBatch(batch: SnapshotPlan[], results: Map<string, FunctionModuleResult>): Promise<void> {
  const prepared = await Promise.all(batch.map(prepareSnapshot));
  try {
    for (const item of prepared) {
      const result = "error" in item ? { error: item.error } : await importSnapshot(item);
      commit(item.plan, result);
      results.set(item.plan.path, result);
    }
  } finally {
    await Promise.all(prepared.map((item) => item.snapshotPath && unlink(item.snapshotPath).catch(() => undefined)));
  }
}

type PreparedSnapshot =
  | { plan: SnapshotPlan; snapshotPath: string; compiled: string; existsBeforeImport: boolean }
  | { plan: SnapshotPlan; snapshotPath: string | null; error: Error };

async function prepareSnapshot(plan: SnapshotPlan): Promise<PreparedSnapshot> {
  let compiled: string;
  try {
    compiled = transpilers[plan.path.toLowerCase().endsWith(".ts") ? "ts" : "js"].transformSync(plan.source);
  } catch (error) {
    return { plan, snapshotPath: null, error: asError(error) };
  }
  const snapshotPath = runtimeSnapshotPath(plan.path, plan.sourceDigest);
  try {
    await writeFile(snapshotPath, compiled, { flag: "wx" });
    return { plan, snapshotPath, compiled, existsBeforeImport: existsSync(snapshotPath) };
  } catch (error) {
    return { plan, snapshotPath, error: snapshotError(error, "write", false, snapshotPath, compiled) };
  }
}

async function importSnapshot(item: { snapshotPath: string; compiled: string; existsBeforeImport: boolean }): Promise<FunctionModuleResult> {
  stats.snapshotImports += 1;
  try {
    return { module: await import(pathToFileURL(item.snapshotPath).href) as FunctionModuleExports };
  } catch (error) {
    return { error: snapshotError(error, "import", item.existsBeforeImport, item.snapshotPath, item.compiled) };
  }
}

function snapshotError(error: unknown, phase: string, existsBeforeImport: boolean, snapshotPath: string, compiled: string): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `${detail} [snapshot phase=${phase} existsBeforeImport=${existsBeforeImport} existsAfterError=${existsSync(snapshotPath)} compiledBytes=${Buffer.byteLength(compiled)} bun=${Bun.version}]`,
    { cause: error },
  );
}

function commit(plan: SnapshotPlan, result: FunctionModuleResult): void {
  inflight.delete(plan.key);
  plan.settle(result);
  const current = cache.get(plan.path);
  if (current && current.generation > plan.generation) return;
  const evaluated = "module" in result ? result.module : result.error;
  const hotDependencies = new Map(hotRuntimeSourcesOf(evaluated)
    .map((dependency) => [dependency, loadedHotRuntimeFingerprint(dependency) ?? "unloaded"] as const));
  if ("module" in result) {
    cache.set(plan.path, { sourceDigest: plan.sourceDigest, hotDependencies, module: result.module, error: null, attempts: 0, retryAt: 0, generation: plan.generation });
    return;
  }
  const attempts = plan.attempts + 1;
  cache.set(plan.path, {
    sourceDigest: plan.sourceDigest,
    hotDependencies,
    module: null,
    error: result.error,
    attempts,
    retryAt: Date.now() + runtimeRetryDelayMs(attempts),
    generation: plan.generation,
  });
}

function pruneDirectory(directory: string, present: Set<string>): void {
  for (const path of cache.keys()) {
    if (dirname(path) === directory && !present.has(path)) cache.delete(path);
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
