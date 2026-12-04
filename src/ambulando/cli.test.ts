import { test, expect } from "bun:test";
import { runFreshAppCli } from "./cli";

test("fresh CLI maps only supported tools and does not probe a legacy route for unsupported commands", async () => {
  const calls: unknown[] = [],
    flags = new Map([
      ["--unassign", "true"],
      ["--body-file", "body.txt"],
      [
        "--captured-base-json",
        '{"row_version":"2","base_body_sha256_hex":"hash"}',
      ],
    ]);
  const run = (args: string[]) =>
    runFreshAppCli(
      args,
      (key) => flags.get(key),
      () => "Document bytes",
      async (action, body) => {
        calls.push([action, body]);
        return body;
      },
      { transportProfile: "fresh_app" },
    );
  expect(await run(["task", "assign", "task-id"])).toEqual({
    taskId: "task-id",
    assigneeNpub: null,
  });
  expect(await run(["doc", "update", "doc-id"])).toMatchObject({
    documentId: "doc-id",
    body: "Document bytes",
    captured_base: { row_version: "2" },
  });
  expect(await run(["goal", "get", "file-id"])).toEqual({ fileId: "file-id" });
  await expect(run(["goal", "create"])).rejects.toThrow(
    "Fresh app command unsupported",
  );
  expect(calls).toHaveLength(3);
});
