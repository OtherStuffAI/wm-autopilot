import { test, expect } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreTestFixture } from "./core-test-fixture";

test("an occupied dedicated fixture fails before spawning or touching another fixture state", async () => {
  const root = await mkdtemp(join(tmpdir(), "fixture-lock-test-")),
    directory = join(root, "fresh-autopilot-fixture");
  const previous = process.env.AMBULANDO_CORE_FIXTURE_SCRIPT,
    schema = process.env.AMBULANDO_CORE_SCHEMA_PATH;
  try {
    await mkdir(directory);
    await mkdir(join(directory, ".autopilot-test-lock"));
    process.env.AMBULANDO_CORE_FIXTURE_SCRIPT = join(directory, "fixture.ts");
    process.env.AMBULANDO_CORE_SCHEMA_PATH = "synthetic-schema";
    await expect(coreTestFixture()).rejects.toThrow(
      "Dedicated core fixture is in use",
    );
  } finally {
    if (previous === undefined)
      delete process.env.AMBULANDO_CORE_FIXTURE_SCRIPT;
    else process.env.AMBULANDO_CORE_FIXTURE_SCRIPT = previous;
    if (schema === undefined) delete process.env.AMBULANDO_CORE_SCHEMA_PATH;
    else process.env.AMBULANDO_CORE_SCHEMA_PATH = schema;
    await rm(root, { recursive: true, force: true });
  }
});
