// Turn evidence for first_request_required executor turns: write-once sidecar, strict validator, MAC over fields and
// the exact reply text. Pure filesystem tests in a private temp dir; no model, no Pi.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeE1TurnMac, E1_TURN_EVIDENCE_FILE, E1_TURN_NONCE_ENV, isE1TurnNonce, newE1TurnNonce, verifyE1TurnEvidence, writeE1TurnEvidenceOnce,
  type E1TurnEvidenceFields, type E1TurnEvidenceRefusal,
} from "./e1-turn-evidence.ts";
import flightDeckE1Extension from "./flightdeck-e1-extension.ts";
import { E1_PI_TOOL_POLICY_ENV, E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED } from "./restricted-pi-launcher.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function privateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "e1-turn-evidence-"));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

const SESSION = "e1-exec-1";
const REPLY = "It is 10:42 in the thread.";
const good: E1TurnEvidenceFields = { v: 1, session_id: SESSION, completed: true, read_ok_seq: 2, final_seq: 3, final_stop_reason: "stop", final_tool_calls: 0, pre_read_text: false };

function written(fields: Partial<E1TurnEvidenceFields> = {}, text = REPLY) {
  const dir = privateDir();
  const nonce = newE1TurnNonce();
  const all = { ...good, ...fields } as E1TurnEvidenceFields;
  writeE1TurnEvidenceOnce(dir, { ...all, mac: computeE1TurnMac(nonce, all, text) });
  return { dir, nonce, path: join(dir, E1_TURN_EVIDENCE_FILE) };
}

const verify = (w: { dir: string; nonce: string }, replyBody = REPLY, sessionId = SESSION) =>
  verifyE1TurnEvidence({ dir: w.dir, sessionId, nonceHex: w.nonce, replyBody });

describe("E1 turn evidence", () => {
  test("accepts a completed turn: read 2xx, later final stop with no tool call, MAC over the exact reply", () => {
    const w = written();
    expect(verify(w)).toEqual({ ok: true });
    // The executor trims; the MAC is over the trimmed text on both sides.
    expect(verify(w, `  ${REPLY}\n`)).toEqual({ ok: true });
    // Content-free on disk: no reply text and no nonce.
    const raw = readFileSync(w.path, "utf8");
    expect(raw).not.toContain(REPLY);
    expect(raw).not.toContain(w.nonce);
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["completed", "final_seq", "final_stop_reason", "final_tool_calls", "mac", "pre_read_text", "read_ok_seq", "session_id", "v"]);
    expect(verify(written({ pre_read_text: true }))).toEqual({ ok: true });
  });

  test("refuses every non-normal final or missing read", () => {
    expect(verify(written({ read_ok_seq: null }))).toEqual({ ok: false, reason: "no_read" });
    expect(verify(written({ read_ok_seq: 3, final_seq: 3 }))).toEqual({ ok: false, reason: "order" });
    expect(verify(written({ read_ok_seq: 4, final_seq: 3 }))).toEqual({ ok: false, reason: "order" });
    for (const reason of ["length", "error", "aborted", "toolUse", "pending"]) {
      expect(verify(written({ final_stop_reason: reason }))).toEqual({ ok: false, reason: "stop_reason" });
    }
    expect(verify(written({ final_tool_calls: 1 }))).toEqual({ ok: false, reason: "tool_calls" });
    expect(verify(written({ session_id: "e1-exec-other" }))).toEqual({ ok: false, reason: "session" });
  });

  test("binds the reply and every field: byte flips, a different nonce or an edited field fail the MAC", () => {
    const w = written();
    expect(verify(w, `${REPLY}!`)).toEqual({ ok: false, reason: "mac" });
    expect(verify(w, REPLY.replace("10", "11"))).toEqual({ ok: false, reason: "mac" });
    expect(verify({ dir: w.dir, nonce: newE1TurnNonce() })).toEqual({ ok: false, reason: "mac" });
    const evidence = JSON.parse(readFileSync(w.path, "utf8"));
    for (const edit of [{ final_stop_reason: "length" }, { read_ok_seq: 1 }, { final_seq: 4 }, { session_id: "x" }, { final_tool_calls: 0, read_ok_seq: 0 }, { pre_read_text: true }]) {
      const tampered = privateDir();
      writeFileSync(join(tampered, E1_TURN_EVIDENCE_FILE), JSON.stringify({ ...evidence, ...edit }), { mode: 0o600 });
      expect(verifyE1TurnEvidence({ dir: tampered, sessionId: SESSION, nonceHex: w.nonce, replyBody: REPLY })).toEqual({ ok: false, reason: "mac" });
    }
  });

  test("refuses missing, symlinked, wrong-mode, oversize and malformed files", () => {
    expect(verifyE1TurnEvidence({ dir: privateDir(), sessionId: SESSION, nonceHex: newE1TurnNonce(), replyBody: REPLY })).toEqual({ ok: false, reason: "missing" });

    const real = written();
    const linked = privateDir();
    symlinkSync(real.path, join(linked, E1_TURN_EVIDENCE_FILE));
    expect(verifyE1TurnEvidence({ dir: linked, sessionId: SESSION, nonceHex: real.nonce, replyBody: REPLY })).toEqual({ ok: false, reason: "not_regular" });

    const loose = written();
    chmodSync(loose.path, 0o644);
    expect(verify(loose)).toEqual({ ok: false, reason: "mode" });

    const big = written();
    const evidence = JSON.parse(readFileSync(big.path, "utf8"));
    rmSync(big.path);
    writeFileSync(big.path, JSON.stringify({ ...evidence, pad: "x".repeat(5000) }), { mode: 0o600 });
    expect(verify(big)).toEqual({ ok: false, reason: "size" });

    const shapes: unknown[] = [
      "not json", "[]", "null",
      { ...evidence, extra: 1 },
      Object.fromEntries(Object.entries(evidence).filter(([key]) => key !== "read_ok_seq")),
      { ...evidence, v: 2 }, { ...evidence, completed: false }, { ...evidence, final_seq: -1 }, { ...evidence, final_seq: 1.5 },
      { ...evidence, final_tool_calls: "0" }, { ...evidence, final_stop_reason: "end_turn" }, { ...evidence, mac: "ab" },
      { ...evidence, mac: evidence.mac.toUpperCase() }, { ...evidence, read_ok_seq: "2" }, { ...evidence, pre_read_text: 0 },
    ];
    for (const shape of shapes) {
      const dir = privateDir();
      writeFileSync(join(dir, E1_TURN_EVIDENCE_FILE), typeof shape === "string" ? shape : JSON.stringify(shape), { mode: 0o600 });
      expect(verifyE1TurnEvidence({ dir, sessionId: SESSION, nonceHex: big.nonce, replyBody: REPLY })).toEqual({ ok: false, reason: "invalid" });
    }
  });

  test("write-once: a second write (or a pre-existing file) throws and leaves the first file unchanged; no temp files remain", () => {
    const w = written();
    const before = readFileSync(w.path, "utf8");
    const other = { ...good, final_stop_reason: "stop" } as E1TurnEvidenceFields;
    expect(() => writeE1TurnEvidenceOnce(w.dir, { ...other, mac: computeE1TurnMac(w.nonce, other, "forged") })).toThrow();
    expect(readFileSync(w.path, "utf8")).toBe(before);
    expect(readdirSync(w.dir)).toEqual([E1_TURN_EVIDENCE_FILE]);
    const stat = statSync(w.path);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  test("never throws: an unusable nonce or unreadable input is a refusal", () => {
    const w = written();
    expect(verifyE1TurnEvidence({ dir: w.dir, sessionId: SESSION, nonceHex: "not-a-nonce", replyBody: REPLY })).toEqual({ ok: false, reason: "invalid" });
  });

  test("nonce format is exactly 64 lowercase hex; the MAC refuses anything else", () => {
    const nonce = newE1TurnNonce();
    expect(isE1TurnNonce(nonce)).toBe(true);
    expect(newE1TurnNonce()).not.toBe(nonce);
    for (const bad of [undefined, "", nonce.toUpperCase(), nonce.slice(2), `${nonce}00`, 42]) expect(isE1TurnNonce(bad)).toBe(false);
    expect(() => computeE1TurnMac("ab", good, REPLY)).toThrow("Invalid E1 turn nonce");
  });
});

/** Drives the reviewed extension's evidence handlers with Pi-shaped events (no Pi), then verifies with the executor's validator. */
function extensionTurn(events: Array<[string, unknown]>, replyBody: string) {
  const dir = privateDir();
  const nonce = newE1TurnNonce();
  const saved = { ...process.env };
  const handlers = new Map<string, (event: unknown) => unknown>();
  try {
    process.env = {
      ...saved, WINGMAN_URL: "http://127.0.0.1:1", WINGMAN_CAPABILITY: "c", SESSION_ID: SESSION, HOME: dir, PI_CODING_AGENT_DIR: dir,
      [E1_PI_TOOL_POLICY_ENV]: E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED, [E1_TURN_NONCE_ENV]: nonce,
    };
    flightDeckE1Extension({ registerTool: () => {}, on: (event: string, handler: (event: unknown) => unknown) => { handlers.set(event, handler); } } as any);
  } finally {
    process.env = saved;
  }
  for (const [type, event] of events) handlers.get(type)?.(event);
  const evidence = (() => { try { return JSON.parse(readFileSync(join(dir, E1_TURN_EVIDENCE_FILE), "utf8")); } catch { return null; } })();
  return { evidence, verdict: verifyE1TurnEvidence({ dir, sessionId: SESSION, nonceHex: nonce, replyBody }) };
}

const assistant = (text: string, stopReason: string, toolCalls = 0) => ["message_end", { message: {
  role: "assistant", stopReason,
  content: [...(text ? [{ type: "text", text }] : []), ...Array.from({ length: toolCalls }, () => ({ type: "toolCall", id: "c", name: "flightdeck_thread_read", arguments: {} }))],
} }] as [string, unknown];
const readEnd = (status: number, isError = false) => ["tool_execution_end", { toolName: "flightdeck_thread_read", isError, result: { details: { status } } }] as [string, unknown];
const settled: [string, unknown] = ["agent_settled", {}];

describe("extension turn evidence (handlers driven directly)", () => {
  test("read 200 then a final stop: accepted; text before the read is flagged and bound", () => {
    expect(extensionTurn([assistant("", "toolUse", 1), readEnd(200), assistant(REPLY, "stop"), settled], REPLY)).toMatchObject({
      evidence: { read_ok_seq: 2, final_seq: 3, final_stop_reason: "stop", final_tool_calls: 0, pre_read_text: false }, verdict: { ok: true },
    });
    const pre = extensionTurn([assistant("Checking. ", "toolUse", 1), readEnd(200), assistant(REPLY, "stop"), settled], `Checking. ${REPLY}`);
    expect(pre).toMatchObject({ evidence: { pre_read_text: true }, verdict: { ok: true } });
    // The MAC covers all assistant text: the answer alone does not match.
    expect(extensionTurn([assistant("Checking. ", "toolUse", 1), readEnd(200), assistant(REPLY, "stop"), settled], REPLY).verdict).toEqual({ ok: false, reason: "mac" });
  });

  test("refusals: length or error final after a read, failed reads (status or isError), no read, trailing tool call, no settle", () => {
    const cases: Array<[Array<[string, unknown]>, string, E1TurnEvidenceRefusal]> = [
      [[assistant("", "toolUse", 1), readEnd(200), assistant("Partial", "length"), settled], "Partial", "stop_reason"],
      [[assistant("", "toolUse", 1), readEnd(200), assistant("Partial", "error"), settled], "Partial", "stop_reason"],
      [[assistant("", "toolUse", 1), readEnd(422), assistant(REPLY, "stop"), settled], REPLY, "no_read"],
      [[assistant("", "toolUse", 1), readEnd(200, true), assistant(REPLY, "stop"), settled], REPLY, "no_read"],
      [[assistant("Pong", "length"), settled], "Pong", "no_read"],
      [[assistant("", "toolUse", 1), readEnd(200), assistant("", "toolUse", 1), settled], "", "stop_reason"],
      [[assistant("", "toolUse", 1), readEnd(200), assistant(REPLY, "stop")], REPLY, "missing"],
      [[settled], REPLY, "missing"],
    ];
    for (const [events, reply, reason] of cases) expect(extensionTurn(events, reply).verdict).toEqual({ ok: false, reason });
  });

  test("a second settle never rewrites the evidence", () => {
    const turn = extensionTurn([assistant("", "toolUse", 1), readEnd(200), assistant(REPLY, "stop"), settled, assistant("later", "length"), settled], REPLY);
    expect(turn.verdict).toEqual({ ok: true });
  });
});
