import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Synthetic pipeline function sources for loader tests; no production stores are imported. */

export const hotRuntimeModulePath = join(import.meta.dir, "hot-runtime-module.ts");

/** Source whose top-level evaluation is counted under `globalThis[counter]`. */
export function countedFunctionSource(name: string, counter: string, body = "return { instance, value: 1 };"): string {
  return `
const store = globalThis as Record<string, number>;
store[${JSON.stringify(counter)}] = (store[${JSON.stringify(counter)}] ?? 0) + 1;
const instance = crypto.randomUUID();
export const name = ${JSON.stringify(name)};
export const description = "Synthetic loader fixture.";
export default async function run() { ${body} }
`;
}

/** Core function that loads `./helpers/root.ts` through the real hot runtime importer. */
export function hotFunctionSource(name: string): string {
  return `
import { importHotRuntimeModule } from ${JSON.stringify(hotRuntimeModulePath)};
export const name = ${JSON.stringify(name)};
const helper = await importHotRuntimeModule<{ read: () => { value: string; evaluations: number } }>(new URL("./helpers/root.ts", import.meta.url));
export default helper.read;
`;
}

export function hotHelperRootSource(counter: string): string {
  return `
import { leafValue } from "./leaf.ts";
const store = globalThis as Record<string, number>;
store[${JSON.stringify(counter)}] = (store[${JSON.stringify(counter)}] ?? 0) + 1;
const evaluations = store[${JSON.stringify(counter)}];
export function read() { return { value: leafValue(), evaluations }; }
`;
}

export function hotHelperLeafSource(value: string): string {
  return `export function leafValue() { return ${JSON.stringify(value)}; }\n`;
}

export function writeFile(path: string, source: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}

export function snapshotFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.startsWith(".wingmen-hot-"));
}

/** Production-shaped user directory: `count` small function files. */
export function writeSyntheticFunctionDirectory(directory: string, count: number): void {
  mkdirSync(directory, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    writeFileSync(
      join(directory, `synthetic-pipeline-function-${String(index).padStart(4, "0")}.v1.ts`),
      `export const name = "user.synthetic${index}";\nexport default async (input: Record<string, unknown>) => ({ ...input, index: ${index} });\n`,
    );
  }
}

/**
 * Child-process probe: repeated registry loads over a synthetic user directory, then a lazy
 * first-time CommonJS require like the agent adapter factory performs at session launch.
 * Usage: bun function-loader-test-support.ts <files> <loads>
 */
async function runRepeatedLoadProbe(files: number, loads: number): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "wingmen-loader-probe-"));
  process.env.WINGMEN_PIPELINES_ROOT = join(root, "pipelines");
  try {
    const { loadPipelineFunctionRegistry } = await import("./function-loader");
    const { functionModuleCacheStats } = await import("./function-module-cache");
    const alias = "synthetic-owner";
    const functionsDirectory = join(root, "pipelines", "users", alias, "functions");
    writeSyntheticFunctionDirectory(functionsDirectory, files);
    const emptyCore = join(root, "core");
    mkdirSync(emptyCore);
    const samples: Array<{ load: number; rssMB: number }> = [];
    let failures = 0;
    for (let load = 1; load <= loads; load += 1) {
      const loaded = await loadPipelineFunctionRegistry(alias, {}, { coreFunctionsDirectory: emptyCore });
      failures += loaded.records.filter((record) => record.status !== "ok").length;
      if (load === 1 || load % 10 === 0) {
        Bun.gc(true);
        samples.push({ load, rssMB: Math.round(process.memoryUsage().rss / 1e6) });
      }
    }
    const lazyDirectory = join(root, "lazy");
    writeFile(join(lazyDirectory, "lazy-adapter.ts"), "export class LazyAdapter { ready = true; }\n");
    Bun.resolveSync(join(lazyDirectory, "lazy-adapter.ts"), lazyDirectory);
    const launch = async () => {
      const { LazyAdapter } = require(join(lazyDirectory, "lazy-adapter.ts")) as { LazyAdapter: new () => { ready: boolean } };
      return new LazyAdapter().ready;
    };
    const lazyRequire = await launch();
    console.log(JSON.stringify({
      samples,
      failures,
      lazyRequire,
      stats: functionModuleCacheStats(),
      snapshotsLeft: snapshotFiles(functionsDirectory).length,
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await runRepeatedLoadProbe(Number(process.argv[2] ?? 384), Number(process.argv[3] ?? 110));
}
