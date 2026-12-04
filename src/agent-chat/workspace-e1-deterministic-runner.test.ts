import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nip19 } from "nostr-tools";
import {
  DeterministicE1ModelRunner, deriveThreadFactReply, E1_DETERMINISTIC_HOLD_FILE, E1_DETERMINISTIC_QUOTE_MAX_BYTES, E1_REASONER_DETERMINISTIC,
  E1_REASONER_ENV, e1DeterministicHoldState, parseE1Reasoner,
} from "./workspace-e1-deterministic-runner";
import { E1ExecutorRegistry } from "./workspace-e1-executor";

const dirs: string[] = [];
const servers: Array<{ stop: (force?: boolean) => void }> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) server.stop(true);
});
function privateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "e1-det-hold-"));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}
function makeHold(dir: string): string {
  const path = join(dir, E1_DETERMINISTIC_HOLD_FILE);
  writeFileSync(path, "", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

const BOT = "b".repeat(64);
const OWNER = "a".repeat(64);
const MEMBER = "c".repeat(64);
const HEADER = `[${E1_REASONER_DETERMINISTIC}] Quoted from this thread (scripted, no model):`;

describe("parseE1Reasoner (trusted env, isolated host only)", () => {
  test("absent keeps the restricted Pi executor; exact value on the restricted host selects the deterministic runner", () => {
    expect(parseE1Reasoner({}, true)).toBe("pi");
    expect(parseE1Reasoner({}, false)).toBe("pi");
    expect(parseE1Reasoner({ ENC_ISO_PI_TOOL_POLICY: "first_request_required" }, true)).toBe("pi");
    expect(parseE1Reasoner({ [E1_REASONER_ENV]: E1_REASONER_DETERMINISTIC }, true)).toBe("deterministic");
  });

  test("unknown or empty values, the normal host, or any Pi tool policy alongside make the executor unavailable", () => {
    for (const bad of ["", "deterministic", "DETERMINISTIC-THREAD-FACT-V1", " deterministic-thread-fact-v1", "deterministic-thread-fact-v2", "scripted-v1"]) {
      expect(parseE1Reasoner({ [E1_REASONER_ENV]: bad }, true)).toBe("unavailable");
    }
    expect(parseE1Reasoner({ [E1_REASONER_ENV]: E1_REASONER_DETERMINISTIC }, false)).toBe("unavailable");
    for (const policy of ["first_request_required", "", "other"]) {
      expect(parseE1Reasoner({ [E1_REASONER_ENV]: E1_REASONER_DETERMINISTIC, ENC_ISO_PI_TOOL_POLICY: policy }, true)).toBe("unavailable");
    }
  });
});

describe("deriveThreadFactReply", () => {
  const ctx = { instructionRecordUuid: "q", botPubkeyHex: BOT };

  test("quotes every non-instruction, non-bot body in the returned order", () => {
    const messages = [
      { id: "root", author_pubkey: OWNER, body: "Pilot thread" },
      { id: "fact", author_pubkey: OWNER, body: "Remember this code word: X1" },
      { id: "bot-old", author_pubkey: BOT, body: "earlier bot reply" },
      { id: "m", author_pubkey: MEMBER, body: "member note" },
      { id: "q", author_pubkey: OWNER, body: "What is the code word?" },
    ];
    expect(deriveThreadFactReply(messages, ctx)).toBe(`${HEADER}\nPilot thread\nRemember this code word: X1\nmember note`);
  });

  test("none, blank-only or malformed bodies give null (never default text)", () => {
    expect(deriveThreadFactReply([], ctx)).toBeNull();
    expect(deriveThreadFactReply([{ id: "q", author_pubkey: OWNER, body: "question" }], ctx)).toBeNull();
    expect(deriveThreadFactReply([{ id: "b", author_pubkey: BOT, body: "bot" }], ctx)).toBeNull();
    expect(deriveThreadFactReply([{ id: "x", author_pubkey: OWNER, body: "  \n " }, { id: "y", author_pubkey: OWNER, body: 42 }], ctx)).toBeNull();
  });

  test("the 4 KiB bound counts UTF-8 bytes of the quote: at the limit accepted, one byte over refused (no truncation)", () => {
    const at = "x".repeat(E1_DETERMINISTIC_QUOTE_MAX_BYTES);
    expect(deriveThreadFactReply([{ id: "f", author_pubkey: OWNER, body: at }], ctx)).toBe(`${HEADER}\n${at}`);
    expect(deriveThreadFactReply([{ id: "f", author_pubkey: OWNER, body: `${at}x` }], ctx)).toBeNull();
    // Two bodies joined by one newline byte.
    const half = "y".repeat(E1_DETERMINISTIC_QUOTE_MAX_BYTES / 2);
    expect(deriveThreadFactReply([{ id: "1", author_pubkey: OWNER, body: half }, { id: "2", author_pubkey: OWNER, body: half }], ctx)).toBeNull();
    // Multi-byte characters count as bytes, not characters.
    expect(deriveThreadFactReply([{ id: "f", author_pubkey: OWNER, body: "é".repeat(2049) }], ctx)).toBeNull();
  });
});

describe("restart-proof hold (presence only, before any session, capability or read)", () => {
  test("hold state: absent; held only for a regular, owned, 0600, empty file; anything else is invalid (treated as absent)", () => {
    const dir = privateDir();
    const path = join(dir, E1_DETERMINISTIC_HOLD_FILE);
    expect(e1DeterministicHoldState(path)).toBe("absent");
    makeHold(dir);
    expect(e1DeterministicHoldState(path)).toBe("held");
    chmodSync(path, 0o644);
    expect(e1DeterministicHoldState(path)).toBe("invalid");
    chmodSync(path, 0o600);
    writeFileSync(path, "x");
    expect(e1DeterministicHoldState(path)).toBe("invalid");
    rmSync(path);
    const target = makeHold(privateDir());
    symlinkSync(target, path);
    expect(e1DeterministicHoldState(path)).toBe("invalid");
    rmSync(path);
    mkdirSync(path);
    expect(e1DeterministicHoldState(path)).toBe("invalid");
  });

  function harness(holdPath?: string, extra: { holdMaxMs?: number } = {}) {
    let hits = 0;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { hits += 1; return Response.json({ error: "x" }, { status: 500 }); } });
    servers.push(server);
    const registry = new E1ExecutorRegistry();
    let registered = 0;
    const register = registry.register.bind(registry);
    registry.register = (snapshot, status) => { registered += 1; register(snapshot, status); };
    let issued = 0;
    const runner = new DeterministicE1ModelRunner({
      registry,
      subscription: { subscriptionId: "sub-1", towerServiceNpub: "npub1tower", workspaceId: "ws", managedByNpub: "npub1owner", botNpub: nip19.npubEncode("b".repeat(64)) } as any,
      wingmanUrl: `http://127.0.0.1:${server.port}`,
      issueCapability: () => { issued += 1; return { token: "t" }; },
      revokeCapability: () => {},
      holdPath, holdPollMs: 10, ...extra,
    });
    const input = { workspace_uuid: "ws", family: "message", record_uuid: "r", revision_write_uuid: "w", channel_uuid: "c", thread_uuid: "", author_pubkey: "a".repeat(64), decoded: {} as any, execution_id: "exec-1", instruction_uuid: "ins-1" };
    return { runner, input, counts: () => ({ hits, registered, issued }) };
  }

  test("while held: no session, no capability, no request; after removal the turn proceeds", async () => {
    const dir = privateDir();
    const hold = makeHold(dir);
    const h = harness(hold);
    let settled = false;
    const turn = h.runner.runInference(h.input).catch((error) => error).finally(() => { settled = true; });
    await Bun.sleep(150);
    expect(settled).toBe(false);
    expect(h.counts()).toEqual({ hits: 0, registered: 0, issued: 0 });
    rmSync(hold);
    const error = await turn;
    // The double server answers 500, so the (real) read is refused; what matters is that it happened only after the hold.
    expect(error).toMatchObject({ code: "invalid_e1_envelope" });
    expect(h.counts()).toEqual({ hits: 1, registered: 1, issued: 1 });
  });

  test("the hold's own bound refuses the turn with no session, capability or read (never falls through)", async () => {
    const hold = makeHold(privateDir());
    const h = harness(hold, { holdMaxMs: 120 });
    await expect(h.runner.runInference(h.input)).rejects.toMatchObject({ code: "invalid_e1_envelope", message: "Deterministic hold bound exceeded" });
    expect(h.counts()).toEqual({ hits: 0, registered: 0, issued: 0 });
  });

  test("no hold path, a missing file or an invalid entry: no wait", async () => {
    for (const setup of [() => undefined, () => join(privateDir(), E1_DETERMINISTIC_HOLD_FILE), () => { const d = privateDir(); const p = join(d, E1_DETERMINISTIC_HOLD_FILE); writeFileSync(p, "x", { mode: 0o600 }); return p; }]) {
      const h = harness(setup(), { holdMaxMs: 60_000 });
      await expect(h.runner.runInference(h.input)).rejects.toMatchObject({ code: "invalid_e1_envelope" });
      expect(h.counts()).toEqual({ hits: 1, registered: 1, issued: 1 });
    }
  });
});
