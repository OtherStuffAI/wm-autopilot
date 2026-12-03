// Isolation-run tool policy for the restricted E1 Pi executor (7e8 P1 constraints): on exactly the E1 tool, the first
// model request of a turn requires a tool call (temperature 0); later requests pin temperature 0 only. Enabled only by
// the trusted launcher env. Unit tests plus real pinned Pi 0.83 against a local stub model server (no real model).
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import flightDeckE1Extension, { applyFirstRequestRequired } from "./flightdeck-e1-extension.ts";
import { buildRestrictedPiLaunch, E1_PI_TOOL_POLICY_ENV, E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED, RestrictedPiLaunchError } from "./restricted-pi-launcher.ts";
import { buildE1PiAcpEnv, E1_PI_LAUNCHER_PATH, parseE1PiToolPolicy, prepareE1PiAgentDir, readE1PiModelConfig, resolveE1PiBinaries } from "./restricted-pi-runtime.ts";
import { readFileSync } from "node:fs";
import { E1_TURN_EVIDENCE_FILE, E1_TURN_NONCE_ENV, newE1TurnNonce, verifyE1TurnEvidence } from "./e1-turn-evidence.ts";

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

const E1_TOOL = { type: "function", function: { name: "flightdeck_thread_read", parameters: { type: "object" } } };
const base = { model: "m", stream: true, stream_options: { include_usage: true }, tools: [E1_TOOL] };

describe("first_request_required payload rule (total, pure)", () => {
  test("first request (no tool result, no assistant tool_calls): required at temperature 0; nothing else touched", () => {
    const payload = { ...base, messages: [{ role: "system", content: "s" }, { role: "user", content: "q" }] };
    const out = applyFirstRequestRequired(payload) as Record<string, unknown>;
    expect(out).toEqual({ ...payload, tool_choice: "required", temperature: 0 });
    for (const key of ["model", "messages", "tools", "stream", "stream_options"] as const) expect(out[key]).toBe((payload as Record<string, unknown>)[key]);
  });

  test("later requests (a tool result or an assistant tool_calls message): temperature 0 only, no forced tool", () => {
    const afterResult = { ...base, messages: [{ role: "user", content: "q" }, { role: "assistant", tool_calls: [{ id: "c1" }] }, { role: "tool", tool_call_id: "c1", content: "r" }] };
    expect(applyFirstRequestRequired(afterResult)).toEqual({ ...afterResult, temperature: 0 });
    const afterCall = { ...base, messages: [{ role: "user", content: "q" }, { role: "assistant", content: "", tool_calls: [{ id: "c1" }] }] };
    expect(applyFirstRequestRequired(afterCall)).toEqual({ ...afterCall, temperature: 0 });
    // An assistant message with an empty tool_calls array is not tool history.
    const emptyCalls = { ...base, messages: [{ role: "assistant", content: "hi", tool_calls: [] }, { role: "user", content: "q" }] };
    expect((applyFirstRequestRequired(emptyCalls) as Record<string, unknown>).tool_choice).toBe("required");
  });

  test("only exactly the E1 tool: missing, empty, extra, renamed or non-function tools leave the payload unchanged", () => {
    const messages = [{ role: "user", content: "q" }];
    for (const tools of [undefined, [], [E1_TOOL, E1_TOOL], [E1_TOOL, { type: "function", function: { name: "other" } }],
      [{ type: "function", function: { name: "flightdeck_doc_read" } }], [{ type: "custom", function: { name: "flightdeck_thread_read" } }], [null], ["x"]]) {
      const payload = { model: "m", messages, ...(tools === undefined ? {} : { tools }) };
      expect(applyFirstRequestRequired(payload)).toBe(payload);
    }
  });

  test("total: malformed payloads and messages never throw (Pi would silently send the unforced payload)", () => {
    for (const value of [null, undefined, "x", 3, [1], { tools: [E1_TOOL], messages: "nope" }, { tools: [E1_TOOL], messages: [null, 1, "s", [], { role: 5 }] }]) {
      expect(() => applyFirstRequestRequired(value)).not.toThrow();
    }
    expect((applyFirstRequestRequired({ tools: [E1_TOOL], messages: [null, 1, { role: 5 }] }) as Record<string, unknown>).tool_choice).toBe("required");
  });
});

describe("trusted flag plumbing", () => {
  test("absent keeps Pi defaults; only the exact value enables; anything else fails closed", () => {
    expect(parseE1PiToolPolicy(undefined)).toBeNull();
    expect(parseE1PiToolPolicy("")).toBeNull();
    expect(parseE1PiToolPolicy(E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED)).toBe("first_request_required");
    for (const bad of ["first_required", "FIRST_REQUEST_REQUIRED", "required", " first_request_required", "1"]) expect(() => parseE1PiToolPolicy(bad)).toThrow();
    const env = { ENC_ISO_MODEL_BASE_URL: "http://127.0.0.1:9/v1", ENC_ISO_MODEL_ID: "m" };
    expect(readE1PiModelConfig(env)).toEqual({ baseUrl: "http://127.0.0.1:9/v1", modelId: "m" });
    expect(readE1PiModelConfig({ ...env, ENC_ISO_PI_TOOL_POLICY: "first_request_required" })?.toolPolicy).toBe("first_request_required");
    expect(() => readE1PiModelConfig({ ...env, ENC_ISO_PI_TOOL_POLICY: "always" })).toThrow();
  });

  test("the pi-acp env carries the policy and its turn nonce only when configured; otherwise byte-identical keys", () => {
    const binaries = { nodeBin: "/n", bunBin: "/b", piCli: "/p" };
    const input = { binaries, agentDir: "/a", wingmanUrl: "http://127.0.0.1:1", capability: "c", sessionId: "s" };
    const nonce = newE1TurnNonce();
    const off = buildE1PiAcpEnv({ ...input, model: { baseUrl: "u", modelId: "m" } });
    const on = buildE1PiAcpEnv({ ...input, model: { baseUrl: "u", modelId: "m", toolPolicy: "first_request_required" }, turnNonce: nonce });
    expect(off[E1_PI_TOOL_POLICY_ENV]).toBeUndefined();
    expect(off[E1_TURN_NONCE_ENV]).toBeUndefined();
    expect(on[E1_PI_TOOL_POLICY_ENV]).toBe("first_request_required");
    expect(on[E1_TURN_NONCE_ENV]).toBe(nonce);
    const { [E1_PI_TOOL_POLICY_ENV]: _flag, [E1_TURN_NONCE_ENV]: _nonce, ...rest } = on;
    expect(rest).toEqual(off);
    // The nonce is coupled to the policy in both directions and must be exactly 64 lowercase hex.
    expect(() => buildE1PiAcpEnv({ ...input, model: { baseUrl: "u", modelId: "m", toolPolicy: "first_request_required" } })).toThrow("Invalid E1 turn nonce");
    expect(() => buildE1PiAcpEnv({ ...input, model: { baseUrl: "u", modelId: "m", toolPolicy: "first_request_required" }, turnNonce: nonce.toUpperCase() })).toThrow("Invalid E1 turn nonce");
    expect(() => buildE1PiAcpEnv({ ...input, model: { baseUrl: "u", modelId: "m" }, turnNonce: nonce })).toThrow("Invalid E1 turn nonce");
  });

  test("the extension registers the hook and turn evidence only under the exact policy and refuses any other value", () => {
    const trusted = { WINGMAN_URL: "http://127.0.0.1:1", WINGMAN_CAPABILITY: "c", SESSION_ID: "s", HOME: "/a", PI_CODING_AGENT_DIR: "/a" };
    const saved = { ...process.env };
    try {
      for (const policy of [undefined, E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED] as const) {
        process.env = { ...saved, ...trusted };
        if (policy) Object.assign(process.env, { [E1_PI_TOOL_POLICY_ENV]: policy, [E1_TURN_NONCE_ENV]: newE1TurnNonce() });
        const handlers: string[] = [];
        let tools = 0;
        flightDeckE1Extension({ registerTool: () => { tools += 1; }, on: (event: string) => { handlers.push(event); } } as any);
        expect(handlers).toEqual(policy ? ["before_provider_request", "message_end", "tool_execution_end", "agent_settled"] : []);
        expect(tools).toBe(1);
      }
      process.env = { ...saved, ...trusted, [E1_PI_TOOL_POLICY_ENV]: "first_required" };
      expect(() => flightDeckE1Extension({ registerTool: () => {}, on: () => {} } as any)).toThrow("Invalid E1 Pi tool policy");
      // Under the policy, a missing/malformed nonce or an agent dir that is not HOME refuses to load.
      for (const extra of [{}, { [E1_TURN_NONCE_ENV]: "ab" }, { [E1_TURN_NONCE_ENV]: newE1TurnNonce(), PI_CODING_AGENT_DIR: "/b" }]) {
        process.env = { ...saved, ...trusted, [E1_PI_TOOL_POLICY_ENV]: E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED, ...extra };
        expect(() => flightDeckE1Extension({ registerTool: () => {}, on: () => {} } as any)).toThrow("Invalid E1 turn evidence environment");
      }
    } finally {
      process.env = saved;
    }
  });
});

describe.skipIf(!pinnedPiAvailable())("launcher allowlist (pinned Pi available)", () => {
  test("forwards only the exact policy value into Pi's environment (exit-64 class otherwise); argv unchanged", () => {
    const bins = resolveE1PiBinaries(process.env);
    const agent = prepareE1PiAgentDir({ baseUrl: "http://127.0.0.1:9/v1", modelId: "m" });
    cleanups.push(agent.cleanup);
    const good = {
      WINGMAN_E1_NODE: bins.nodeBin, WINGMAN_E1_PI_CLI: bins.piCli, WINGMAN_E1_PI_AGENT_DIR: agent.dir,
      WINGMAN_E1_PI_PROVIDER: "e1-local", WINGMAN_E1_PI_MODEL: "m", WINGMAN_URL: "http://127.0.0.1:1", WINGMAN_CAPABILITY: "c", SESSION_ID: "s",
    };
    const argv = ["--mode", "rpc", "--no-themes"];
    expect(Object.keys(buildRestrictedPiLaunch(argv, good).env)).not.toContain(E1_PI_TOOL_POLICY_ENV);
    expect(Object.keys(buildRestrictedPiLaunch(argv, good).env)).not.toContain(E1_TURN_NONCE_ENV);
    const nonce = newE1TurnNonce();
    const on = buildRestrictedPiLaunch(argv, { ...good, [E1_PI_TOOL_POLICY_ENV]: "first_request_required", [E1_TURN_NONCE_ENV]: nonce });
    expect(on.env[E1_PI_TOOL_POLICY_ENV]).toBe("first_request_required");
    expect(on.env[E1_TURN_NONCE_ENV]).toBe(nonce);
    for (const bad of ["first_required", "", "first_request_required;x"]) {
      expect(() => buildRestrictedPiLaunch(argv, { ...good, [E1_PI_TOOL_POLICY_ENV]: bad, [E1_TURN_NONCE_ENV]: nonce })).toThrow(RestrictedPiLaunchError);
    }
    // Nonce without policy, policy without nonce, and a malformed nonce all refuse (exit-64 class).
    expect(() => buildRestrictedPiLaunch(argv, { ...good, [E1_TURN_NONCE_ENV]: nonce })).toThrow("Invalid E1 turn nonce");
    for (const bad of [undefined, "", nonce.slice(1), nonce.toUpperCase(), `${nonce}0`]) {
      expect(() => buildRestrictedPiLaunch(argv, { ...good, [E1_PI_TOOL_POLICY_ENV]: "first_request_required", [E1_TURN_NONCE_ENV]: bad })).toThrow("Invalid E1 turn nonce");
    }
    expect(on.args).toEqual(buildRestrictedPiLaunch(argv, good).args);
  });
});

/** Runs one prompt through the production launcher and real Pi against a stub model; returns what the model server saw. */
async function runRealPi(toolPolicy: "first_request_required" | null, script: (body: any) => "tool" | "answer", preamble = "") {
  const modelRequests: any[] = [];
  let toolCalls = 0;
  const sse = (chunks: unknown[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  const base = { id: "x", object: "chat.completion.chunk", created: 0, model: "probe" };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/mcp/wingman/flightdeck") {
        toolCalls += 1;
        return Response.json({ ok: true, encrypted: true, messages: [{ id: "m1", body: "THREAD-CONTEXT" }] });
      }
      if (url.pathname.endsWith("/chat/completions")) {
        const body = await req.json();
        modelRequests.push(body);
        if (script(body) === "tool") {
          return sse([
            ...(preamble ? [{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: preamble }, finish_reason: null }] }] : []),
            { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${modelRequests.length}`, type: "function", function: { name: "flightdeck_thread_read", arguments: JSON.stringify({ limit: 50 }) } }] }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]);
        }
        return sse([{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "final answer" }, finish_reason: "stop" }] }]);
      }
      return Response.json({ data: [{ id: "probe" }] });
    },
  });
  cleanups.push(() => server.stop(true));
  const model = { baseUrl: `http://127.0.0.1:${server.port}/v1`, modelId: "probe", ...(toolPolicy ? { toolPolicy } : {}) };
  const agent = prepareE1PiAgentDir(model);
  cleanups.push(agent.cleanup);
  const turnNonce = toolPolicy ? newE1TurnNonce() : undefined;
  const env = buildE1PiAcpEnv({ binaries: resolveE1PiBinaries(process.env), agentDir: agent.dir, model, wingmanUrl: `http://127.0.0.1:${server.port}`, capability: "cap", sessionId: "e1-session", turnNonce });
  const proc = Bun.spawn([E1_PI_LAUNCHER_PATH, "--mode", "rpc", "--no-themes", "--session", join(agent.dir, "s.jsonl")], { env, cwd: agent.dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(JSON.stringify({ id: "2", type: "prompt", message: "What is the code word?" }) + "\n");
  proc.stdin.flush();
  const lines: any[] = [];
  const nonJson: string[] = [];
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const deadline = Date.now() + 30_000;
  // Turn evidence is written at agent_settled, which Pi emits after agent_end once extension handlers finish.
  while (Date.now() < deadline && !lines.some((l) => l?.type === "agent_settled")) {
    const chunk = await Promise.race([reader.read(), Bun.sleep(500).then(() => null)]);
    if (!chunk || chunk.done) continue;
    buffered += decoder.decode(chunk.value, { stream: true });
    let index: number;
    while ((index = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, index);
      buffered = buffered.slice(index + 1);
      try { lines.push(JSON.parse(line)); } catch { if (line.trim()) nonJson.push(line); }
    }
  }
  proc.kill();
  await proc.exited;
  return { modelRequests, toolCalls, lines, nonJson, agentDir: agent.dir, turnNonce };
}

describe.skipIf(!pinnedPiAvailable())("real Pi 0.83 through the production launcher with the tool policy", () => {
  test("first_request_required: request 1 requires a tool at temperature 0; after the real tool result request 2 is auto; no loop", async () => {
    // A model that would answer directly unless forced: it only calls the tool when tool_choice is "required".
    const run = await runRealPi("first_request_required", (body) => (body.tool_choice === "required" ? "tool" : "answer"));
    expect(run.modelRequests).toHaveLength(2);
    expect(run.modelRequests[0]).toMatchObject({ tool_choice: "required", temperature: 0 });
    expect(run.modelRequests[0].tools.map((t: any) => t.function.name)).toEqual(["flightdeck_thread_read"]);
    expect(run.toolCalls).toBe(1);
    expect(run.modelRequests[1].tool_choice).toBeUndefined();
    expect(run.modelRequests[1].temperature).toBe(0);
    expect(JSON.stringify(run.modelRequests[1].messages)).toContain("THREAD-CONTEXT");
    expect(run.lines.some((l) => l?.type === "agent_end")).toBe(true);
    expect(run.nonJson).toEqual([]);
    // Real Pi wrote the turn evidence: read 2xx, then a normal final stop; no text before the read.
    const evidence = JSON.parse(readFileSync(join(run.agentDir, E1_TURN_EVIDENCE_FILE), "utf8"));
    expect(evidence).toMatchObject({ session_id: "e1-session", completed: true, final_stop_reason: "stop", final_tool_calls: 0, pre_read_text: false });
    expect(evidence.final_seq).toBeGreaterThan(evidence.read_ok_seq);
    expect(verifyE1TurnEvidence({ dir: run.agentDir, sessionId: "e1-session", nonceHex: run.turnNonce!, replyBody: "final answer" })).toEqual({ ok: true });
  }, 45_000);

  test("first_request_required: text before the tool call is flagged pre_read_text and MAC-bound with the answer", async () => {
    const run = await runRealPi("first_request_required", (body) => (body.tool_choice === "required" ? "tool" : "answer"), "Let me look. ");
    expect(run.toolCalls).toBe(1);
    const evidence = JSON.parse(readFileSync(join(run.agentDir, E1_TURN_EVIDENCE_FILE), "utf8"));
    expect(evidence).toMatchObject({ final_stop_reason: "stop", final_tool_calls: 0, pre_read_text: true });
    const verify = (replyBody: string) => verifyE1TurnEvidence({ dir: run.agentDir, sessionId: "e1-session", nonceHex: run.turnNonce!, replyBody });
    expect(verify("Let me look. final answer")).toEqual({ ok: true });
    expect(verify("final answer")).toEqual({ ok: false, reason: "mac" });
  }, 45_000);

  test("policy absent: Pi defaults are unchanged (no tool_choice, no temperature) and the model may answer directly", async () => {
    const run = await runRealPi(null, () => "answer");
    expect(run.modelRequests).toHaveLength(1);
    expect(run.modelRequests[0].tool_choice).toBeUndefined();
    expect(run.modelRequests[0].temperature).toBeUndefined();
    expect(run.toolCalls).toBe(0);
    expect(run.nonJson).toEqual([]);
    // Policy absent: no nonce, no evidence file.
    expect(() => readFileSync(join(run.agentDir, E1_TURN_EVIDENCE_FILE))).toThrow();
  }, 45_000);
});
