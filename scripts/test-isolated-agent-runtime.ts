import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

/** Import-time singletons resolve relative to copied source, never this checkout's active data/config. */
const repository = resolve(import.meta.dir, "..");
const tests = process.argv.slice(2);
if (
  !tests.length ||
  tests.some(
    (path) =>
      !/^src\/[a-zA-Z0-9_./-]+\.test\.ts$/.test(path) || path.includes(".."),
  )
) {
  throw new Error("Pass explicit repository src/*.test.ts paths");
}
const root = await mkdtemp(join(tmpdir(), "autopilot-isolated-tests-"));
let code = 1;
try {
  await cp(join(repository, "src"), join(root, "src"), { recursive: true });
  await cp(join(repository, "package.json"), join(root, "package.json"));
  await cp(join(repository, "clis"), join(root, "clis"), { recursive: true });
  await symlink(join(repository, "node_modules"), join(root, "node_modules"));
  await mkdir(join(root, "tmp"));
  await mkdir(join(root, "data"));
  // Supply only executable lookup and disposable roots BEFORE any product import in the child.
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      ...tests,
      ...(process.env.AMBULANDO_TEST_FILTER
        ? ["--test-name-pattern", process.env.AMBULANDO_TEST_FILTER]
        : []),
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: join(root, "tmp"),
        WINGMAN_CONFIG_DIR: join(root, "config"),
        NODE_ENV: "test",
        WINGMAN_ISOLATED_RUNTIME_TESTS: "1",
        ...(process.env.AMBULANDO_ENROLLMENT_GOLDEN_PATH
          ? {
              AMBULANDO_ENROLLMENT_GOLDEN_PATH:
                process.env.AMBULANDO_ENROLLMENT_GOLDEN_PATH,
            }
          : {}),
        ...(process.env.AMBULANDO_PROTOCOL_GOLDEN_PATH
          ? {
              AMBULANDO_PROTOCOL_GOLDEN_PATH:
                process.env.AMBULANDO_PROTOCOL_GOLDEN_PATH,
            }
          : {}),
        ...(process.env.AMBULANDO_CORE_FIXTURE_SCRIPT
          ? {
              AMBULANDO_CORE_FIXTURE_SCRIPT:
                process.env.AMBULANDO_CORE_FIXTURE_SCRIPT,
              AMBULANDO_CORE_SCHEMA_PATH:
                process.env.AMBULANDO_CORE_SCHEMA_PATH,
              AMBULANDO_CORE_TEST_OBJECTS:
                process.env.AMBULANDO_CORE_TEST_OBJECTS,
            }
          : {}),
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  code = await child.exited;
} finally {
  const ownedKiB = Number(
    new TextDecoder()
      .decode(Bun.spawnSync(["du", "-sk", root]).stdout)
      .split(/\s+/)[0],
  );
  const available = () =>
    Number(
      new TextDecoder()
        .decode(Bun.spawnSync(["df", "-k", tmpdir()]).stdout)
        .trim()
        .split("\n")
        .at(-1)
        ?.split(/\s+/)[3],
    );
  const before = available();
  await rm(root, { recursive: true, force: true });
  const after = available();
  console.error(
    `Isolated runtime cleanup: removed ${ownedKiB} KiB of task-owned source/config/data; disk available ${before} -> ${after} KiB (concurrent filesystem usage may affect delta).`,
  );
}
process.exit(code);
