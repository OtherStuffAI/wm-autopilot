import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise the installed SDK in a separate process so adapter mocks cannot
// replace the actual subprocess decoder that frames Codex JSONL events.
async function decodeSdkEvents(records: string, chunkBytes?: number) {
  const directory = await mkdtemp(join(tmpdir(), "codex-sdk-stream-"));
  try {
    const executable = join(directory, "codex-fixture.mjs");
    await writeFile(executable, `#!${process.execPath}\n
const output = Buffer.from(${JSON.stringify(records)});
process.stdin.resume();
process.stdin.on("end", async () => {
  const size = ${chunkBytes ?? 0} || output.length;
  for (let offset = 0; offset < output.length; offset += size) {
    if (!process.stdout.write(output.subarray(offset, offset + size))) {
      await new Promise(resolve => process.stdout.once("drain", resolve));
    }
    await new Promise(resolve => setImmediate(resolve));
  }
});\n`, { mode: 0o755 });
    const sdkUrl = import.meta.resolve("@openai/codex-sdk");
    const runner = `
      import { Codex } from ${JSON.stringify(sdkUrl)};
      const codex = new Codex({ codexPathOverride: ${JSON.stringify(executable)} });
      const { events } = await codex.startThread().runStreamed("fixture");
      const result = [];
      try {
        for await (const event of events) result.push(event);
        process.stdout.write(JSON.stringify({ events: result }));
      } catch (error) {
        process.stdout.write(JSON.stringify({ error: error.message }));
      }
    `;
    const child = Bun.spawn([process.execPath, "--eval", runner], {
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    return JSON.parse(stdout) as { events?: unknown[]; error?: string };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("SDK JSONL preserves Unicode separators inside command output and CRLF records", async () => {
  const text = `${"prefix 🧡 ".repeat(300)}\u2028line separator\u2029paragraph separator\nreal output newline`;
  const records = [
    { type: "thread.started", thread_id: "fixture" },
    { type: "item.completed", item: { id: "command", type: "command_execution", command: "fixture", aggregated_output: text, exit_code: 0, status: "completed" } },
    { type: "item.completed", item: { id: "answer", type: "agent_message", text: "done" } },
    { type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 } },
  ];
  const result = await decodeSdkEvents(records.map(record => JSON.stringify(record)).join("\r\n") + "\r\n", 7);
  expect(result.error).toBeUndefined();
  expect(result.events).toEqual(records);
});

test("SDK JSONL accepts the final valid record without a trailing LF", async () => {
  const event = { type: "thread.started", thread_id: "fixture-🧡" };
  expect(await decodeSdkEvents(JSON.stringify(event), 1)).toEqual({ events: [event] });
});

test("SDK JSONL still rejects a genuinely incomplete JSON event", async () => {
  const result = await decodeSdkEvents('{"type":"item.completed","item":{"text":"unfinished', 7);
  expect(result.events).toBeUndefined();
  expect(result.error).toStartWith("Failed to parse item:");
});
