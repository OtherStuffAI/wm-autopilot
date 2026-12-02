import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { E1_PI_TOOL_NAMES } from "./e1-pi-tool-contract.ts";
import { buildRestrictedPiLaunch, RestrictedPiLaunchError, assertPiAcpArguments } from "./restricted-pi-launcher.ts";
import { buildE1PiAcpEnv, E1_PI_LAUNCHER_PATH, prepareE1PiAgentDir, resolveE1PiBinaries } from "./restricted-pi-runtime.ts";

function pinnedPiAvailable(): boolean {
  try {
    resolveE1PiBinaries(process.env);
    return true;
  } catch {
    return false;
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

describe("restricted Pi launcher argument policy", () => {
  test("accepts only the pi-acp argument shape", () => {
    expect(() => assertPiAcpArguments(["--mode", "rpc", "--no-themes"])).not.toThrow();
    expect(() => assertPiAcpArguments(["--mode", "rpc", "--no-themes", "--session", "/tmp/s.jsonl"])).not.toThrow();
    for (const extra of [["--tools", "bash"], ["-e", "/tmp/x.ts"], ["@/etc/hosts"], ["--append-system-prompt", "/etc/hosts"], ["--export", "/tmp/o.html"], ["--session", "a", "--approve"]]) {
      expect(() => assertPiAcpArguments(["--mode", "rpc", "--no-themes", ...extra])).toThrow(RestrictedPiLaunchError);
    }
    expect(() => assertPiAcpArguments(["--mode", "json"])).toThrow(RestrictedPiLaunchError);
  });

  test("refuses unpinned binaries, public agent dirs and non-loopback Autopilot URLs", () => {
    const base = {
      WINGMAN_E1_NODE: process.execPath, WINGMAN_E1_PI_CLI: "/bin/sh", WINGMAN_E1_PI_AGENT_DIR: "/tmp",
      WINGMAN_E1_PI_PROVIDER: "e1-local", WINGMAN_E1_PI_MODEL: "m", WINGMAN_URL: "http://127.0.0.1:1", WINGMAN_CAPABILITY: "c", SESSION_ID: "s",
    };
    expect(() => buildRestrictedPiLaunch(["--mode", "rpc", "--no-themes"], base)).toThrow();
    if (!pinnedPiAvailable()) return;
    const bins = resolveE1PiBinaries(process.env);
    const agent = prepareE1PiAgentDir({ baseUrl: "http://127.0.0.1:9/v1", modelId: "m" });
    cleanups.push(agent.cleanup);
    const good = { ...base, WINGMAN_E1_NODE: bins.nodeBin, WINGMAN_E1_PI_CLI: bins.piCli, WINGMAN_E1_PI_AGENT_DIR: agent.dir };
    const launch = buildRestrictedPiLaunch(["--mode", "rpc", "--no-themes", "--session", "/tmp/x.jsonl"], good);
    expect(launch.args).not.toContain("/tmp/x.jsonl");
    expect(launch.args).toContain("--no-builtin-tools");
    expect(launch.args).toContain("--no-session");
    expect(Object.keys(launch.env).sort()).toEqual(["HOME", "PATH", "PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_TELEMETRY", "SESSION_ID", "TMPDIR", "WINGMAN_CAPABILITY", "WINGMAN_URL"]);
    expect(() => buildRestrictedPiLaunch(["--mode", "rpc", "--no-themes"], { ...good, WINGMAN_URL: "https://evil.example" })).toThrow(RestrictedPiLaunchError);
    expect(() => buildRestrictedPiLaunch(["--mode", "rpc", "--no-themes"], { ...good, WINGMAN_E1_PI_AGENT_DIR: "/tmp" })).toThrow(RestrictedPiLaunchError);
  });
});

describe.skipIf(!pinnedPiAvailable())("real Pi 0.83 through the production launcher", () => {
  test("model sees only typed E1 tools, tool calls carry the trusted capability, and no session journal is written", async () => {
    const modelRequests: any[] = [];
    const toolCalls: { authorization: string | null; body: any }[] = [];
    const sse = (chunks: unknown[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/mcp/wingman/flightdeck") {
          toolCalls.push({ authorization: req.headers.get("authorization"), body: await req.json() });
          return Response.json({ ok: true, encrypted: true, messages: [{ id: "m1", body: "DECRYPTED-THREAD-CANARY" }] });
        }
        if (url.pathname.endsWith("/chat/completions")) {
          const body = await req.json();
          modelRequests.push(body);
          const base = { id: "x", object: "chat.completion.chunk", created: 0, model: "probe" };
          const toolCall = (id: string, args: Record<string, unknown>) => sse([
            { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function",
              function: { name: "flightdeck_thread_read", arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]);
          // Turn 1 tries to smuggle routing fields; turn 2 makes a valid call; turn 3 answers.
          if (modelRequests.length === 1) return toolCall("call_1", { limit: 5, channelId: "smuggled-channel", sessionId: "other-session" });
          if (modelRequests.length === 2) return toolCall("call_2", { limit: 5 });
          return sse([{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "final answer" }, finish_reason: "stop" }] }]);
        }
        return Response.json({ data: [{ id: "probe" }] });
      },
    });
    cleanups.push(() => server.stop(true));
    const agent = prepareE1PiAgentDir({ baseUrl: `http://127.0.0.1:${server.port}/v1`, modelId: "probe" });
    cleanups.push(agent.cleanup);
    const env = buildE1PiAcpEnv({
      binaries: resolveE1PiBinaries(process.env),
      agentDir: agent.dir,
      model: { baseUrl: `http://127.0.0.1:${server.port}/v1`, modelId: "probe" },
      wingmanUrl: `http://127.0.0.1:${server.port}`,
      capability: "cap-token-123",
      sessionId: "e1-session-1",
    });

    // pi-acp invokes PI_ACP_PI_COMMAND with exactly these arguments.
    const proc = Bun.spawn([E1_PI_LAUNCHER_PATH, "--mode", "rpc", "--no-themes", "--session", join(agent.dir, "s.jsonl")], {
      env, cwd: agent.dir, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    proc.stdin.write(JSON.stringify({ id: "1", type: "get_state" }) + "\n");
    proc.stdin.write(JSON.stringify({ id: "2", type: "prompt", message: "Summarise the thread." }) + "\n");
    proc.stdin.flush();
    const lines: any[] = [];
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !lines.some((l) => l?.type === "agent_end")) {
      const chunk = await Promise.race([reader.read(), Bun.sleep(500).then(() => null)]);
      if (!chunk || chunk.done) continue;
      buffered += decoder.decode(chunk.value, { stream: true });
      let index: number;
      while ((index = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        try { lines.push(JSON.parse(line)); } catch { /* non-JSON */ }
      }
    }
    proc.kill();
    await proc.exited;

    const state = lines.find((l) => l?.id === "1");
    expect(state?.data?.sessionFile ?? null).toBeNull();
    expect(modelRequests.length).toBeGreaterThanOrEqual(3);
    expect(modelRequests[0].tools.map((t: any) => t.function.name).sort()).toEqual([...E1_PI_TOOL_NAMES].sort());
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.authorization).toBe("Bearer cap-token-123");
    expect(toolCalls[0]!.body).toEqual({ limit: 5, sessionId: "e1-session-1", action: "thread_read" });
    expect(JSON.stringify(modelRequests[1].messages)).toContain("must not have additional properties");
    expect(JSON.stringify(modelRequests[2].messages)).toContain("DECRYPTED-THREAD-CANARY");
    expect(lines.some((l) => l?.type === "agent_end")).toBe(true);

    const files: string[] = [];
    const walk = (dir: string) => { for (const name of readdirSync(dir)) { const p = join(dir, name); statSync(p).isDirectory() ? walk(p) : files.push(p.slice(agent.dir.length)); } };
    walk(agent.dir);
    expect(files.filter((f) => f.includes("session") || f.endsWith(".jsonl"))).toEqual([]);
    const authFile = join(agent.dir, "auth.json");
    if (existsSync(authFile)) expect(readFileSync(authFile, "utf8").trim()).toMatch(/^\{\s*\}$/);
    expect(realpathSync(agent.dir)).toBeTruthy();
  }, 45_000);
});
