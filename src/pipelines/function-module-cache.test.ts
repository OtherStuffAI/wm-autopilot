import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadPipelineFunctionRegistry } from "./function-loader";
import { functionModuleCacheStats } from "./function-module-cache";
import {
  countedFunctionSource,
  hotFunctionSource,
  hotHelperLeafSource,
  hotHelperRootSource,
  snapshotFiles,
  writeFile,
} from "./function-loader-test-support";
import { assertPipelineFunctionPins } from "./pipeline-function-pins";

let root: string;
let core: string;
let previousRoot: string | undefined;
const counters = globalThis as unknown as Record<string, number | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wingmen-function-module-cache-"));
  core = join(root, "core");
  mkdirSync(core);
  previousRoot = process.env.WINGMEN_PIPELINES_ROOT;
  process.env.WINGMEN_PIPELINES_ROOT = join(root, "pipelines");
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.WINGMEN_PIPELINES_ROOT;
  else process.env.WINGMEN_PIPELINES_ROOT = previousRoot;
  rmSync(root, { recursive: true, force: true });
});

const load = () => loadPipelineFunctionRegistry(null, {}, { coreFunctionsDirectory: core });
const recordFor = (loaded: Awaited<ReturnType<typeof load>>, name: string) => loaded.records.find((record) => record.name === name);

describe("pipeline function module cache", () => {
  test("reuses unchanged modules without new snapshot imports and keeps runtime hashes", async () => {
    const counter = `fixture-reuse-${crypto.randomUUID()}`;
    const source = countedFunctionSource("core.reuse", counter);
    writeFile(join(core, "reuse.ts"), source);
    const before = functionModuleCacheStats().snapshotImports;

    const first = await load();
    const second = await load();
    const third = await load();

    expect(counters[counter]).toBe(1);
    expect(functionModuleCacheStats().snapshotImports - before).toBe(1);
    const instances = await Promise.all([first, second, third].map((loaded) => loaded.registry["core.reuse"]!({})));
    expect(new Set(instances.map((result) => result.instance)).size).toBe(1);
    const expectedHash = createHash("sha256").update(source).digest("hex").slice(0, 16);
    expect([first, second, third].map((loaded) => recordFor(loaded, "core.reuse")?.hash)).toEqual([expectedHash, expectedHash, expectedHash]);
    expect(() => assertPipelineFunctionPins({ "core.reuse": expectedHash }, third.registry)).not.toThrow();
    expect(snapshotFiles(core)).toEqual([]);
  });

  test("re-evaluates a changed entry source and rejects stale pins", async () => {
    const counter = `fixture-change-${crypto.randomUUID()}`;
    const path = join(core, "change.ts");
    writeFile(path, countedFunctionSource("core.change", counter, "return { value: 'first' };"));
    const first = await load();
    writeFile(path, countedFunctionSource("core.change", counter, "return { value: 'second' };"));
    const second = await load();

    expect(counters[counter]).toBe(2);
    await expect(second.registry["core.change"]!({})).resolves.toEqual({ value: "second" });
    await expect(first.registry["core.change"]!({})).resolves.toEqual({ value: "first" });
    const firstHash = recordFor(first, "core.change")!.hash!;
    expect(recordFor(second, "core.change")!.hash).not.toBe(firstHash);
    expect(() => assertPipelineFunctionPins({ "core.change": firstHash }, second.registry)).toThrow("Pinned pipeline function changed");
  });

  test("rebuilds hot runtime helpers only when a transitive helper changes", async () => {
    const counter = `fixture-hot-${crypto.randomUUID()}`;
    writeFile(join(core, "hot.ts"), hotFunctionSource("core.hot"));
    writeFile(join(core, "helpers", "root.ts"), hotHelperRootSource(counter));
    writeFile(join(core, "helpers", "leaf.ts"), hotHelperLeafSource("leaf-1"));

    const first = await load();
    const second = await load();
    expect(counters[counter]).toBe(1);
    await expect(second.registry["core.hot"]!({})).resolves.toEqual({ value: "leaf-1", evaluations: 1 });
    expect(recordFor(second, "core.hot")!.hash).toBe(recordFor(first, "core.hot")!.hash);

    writeFile(join(core, "helpers", "leaf.ts"), hotHelperLeafSource("leaf-2"));
    const third = await load();
    await expect(third.registry["core.hot"]!({})).resolves.toEqual({ value: "leaf-2", evaluations: 2 });
    expect(recordFor(third, "core.hot")!.hash).not.toBe(recordFor(second, "core.hot")!.hash);
    expect(() => assertPipelineFunctionPins({ "core.hot": recordFor(second, "core.hot")!.hash! }, third.registry)).toThrow();

    const fourth = await load();
    expect(counters[counter]).toBe(2);
    expect(recordFor(fourth, "core.hot")!.hash).toBe(recordFor(third, "core.hot")!.hash);
    expect(snapshotFiles(core)).toEqual([]);
    expect(snapshotFiles(join(core, "helpers"))).toEqual([]);
  });

  test("coalesces concurrent registry loads into one evaluation", async () => {
    const counter = `fixture-concurrent-${crypto.randomUUID()}`;
    writeFile(join(core, "concurrent.ts"), countedFunctionSource("core.concurrent", counter));
    const loads = await Promise.all(Array.from({ length: 6 }, () => load()));

    expect(counters[counter]).toBe(1);
    const results = await Promise.all(loads.map((loaded) => loaded.registry["core.concurrent"]!({})));
    expect(new Set(results.map((result) => result.instance)).size).toBe(1);
  });

  test("caches an unchanged failure and recovers when the source is fixed", async () => {
    const path = join(core, "flaky.ts");
    writeFile(path, `throw new Error("fixture failure");`);
    const imports = functionModuleCacheStats().snapshotImports;
    const first = await load();
    const second = await load();

    expect(first.records.find((record) => record.path === path)).toMatchObject({ status: "error" });
    expect(second.records.find((record) => record.path === path)?.error).toContain("fixture failure");
    expect(functionModuleCacheStats().snapshotImports - imports).toBe(1);

    writeFile(path, countedFunctionSource("core.flaky", `fixture-flaky-${crypto.randomUUID()}`, "return { value: 'fixed' };"));
    const fixed = await load();
    await expect(fixed.registry["core.flaky"]!({})).resolves.toEqual({ value: "fixed" });
    expect(snapshotFiles(core)).toEqual([]);
  });

  test("recovers when a failing hot helper is fixed without changing the entry", async () => {
    writeFile(join(core, "hot-fail.ts"), hotFunctionSource("core.hotFail"));
    writeFile(join(core, "helpers", "root.ts"), hotHelperRootSource(`fixture-hot-fail-${crypto.randomUUID()}`));
    writeFile(join(core, "helpers", "leaf.ts"), `throw new Error("helper failure");\nexport function leafValue() { return "never"; }\n`);
    const failed = await load();
    expect(failed.records.find((record) => record.path?.endsWith("hot-fail.ts"))?.error).toContain("helper failure");

    writeFile(join(core, "helpers", "leaf.ts"), hotHelperLeafSource("recovered"));
    const recovered = await load();
    await expect(recovered.registry["core.hotFail"]!({})).resolves.toMatchObject({ value: "recovered" });
  });

  test("resolves relative helpers and prunes cache entries for removed files", async () => {
    writeFile(join(core, "lib", "format.ts"), `export const format = (value: string) => value.toUpperCase();\n`);
    writeFile(join(core, "relative.ts"), `
import { format } from "./lib/format.ts";
export const name = "core.relative";
export default async () => ({ text: format("ok") });
`);
    const loaded = await load();
    await expect(loaded.registry["core.relative"]!({})).resolves.toEqual({ text: "OK" });
    const entries = functionModuleCacheStats().entries;

    unlinkSync(join(core, "relative.ts"));
    await load();
    expect(functionModuleCacheStats().entries).toBe(entries - 1);
  });

  test("resolves external packages from the function's own directory", async () => {
    // Package lookup walks up from the source directory, so the fixture lives under the repository's ignored tmp/.
    const base = join(import.meta.dir, "..", "..", "tmp");
    mkdirSync(base, { recursive: true });
    const directory = mkdtempSync(join(base, "function-loader-package-"));
    try {
      writeFile(join(directory, "package.ts"), `
import { base64 } from "@scure/base";
export const name = "core.package";
export default async () => ({ encoded: base64.encode(new Uint8Array([1, 2, 3])) });
`);
      const loaded = await loadPipelineFunctionRegistry(null, {}, { coreFunctionsDirectory: directory });
      await expect(loaded.registry["core.package"]!({})).resolves.toEqual({ encoded: "AQID" });
      expect(snapshotFiles(directory)).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("repeated registry loads (child process)", () => {
  test("plateau across 110 loads of a 384-file directory and allow a lazy first-time require", async () => {
    const child = Bun.spawn(["bun", join(import.meta.dir, "function-loader-test-support.ts"), "384", "110"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    const report = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
      samples: Array<{ load: number; rssMB: number }>;
      failures: number;
      lazyRequire: boolean;
      stats: { snapshotImports: number; reused: number };
      snapshotsLeft: number;
    };
    expect(report.failures).toBe(0);
    expect(report.lazyRequire).toBe(true);
    expect(report.snapshotsLeft).toBe(0);
    expect(report.stats.snapshotImports).toBe(384);
    expect(report.stats.reused).toBe(384 * 109);
    const at10 = report.samples.find((sample) => sample.load === 10)!.rssMB;
    const at110 = report.samples.find((sample) => sample.load === 110)!.rssMB;
    expect(at110 - at10).toBeLessThan(64);
  }, 120_000);
});
