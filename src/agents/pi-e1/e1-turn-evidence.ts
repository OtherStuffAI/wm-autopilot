/**
 * Content-free turn evidence for `first_request_required` executor turns.
 *
 * pi-acp reports every settled turn as `end_turn` (length, provider errors and text-only stops included), so the
 * reviewed extension records what Pi itself saw: the sequence number of the first successful thread read, the
 * stop reason and tool-call count of the last assistant message, whether assistant text preceded that read, and an
 * HMAC-SHA256 (key = the per-turn nonce from
 * the trusted launcher env) over those fields and the exact reply text. The file lives only in the per-turn 0700
 * agent dir, is written once at `agent_settled` (before pi-acp completes the prompt) and is removed with the dir.
 * It holds no model text, no nonce and no keys. The executor is the only judge; anything unexpected refuses.
 */
import { closeSync, constants, fchmodSync, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes, randomBytes } from "@noble/hashes/utils";
import { equalBytes } from "@noble/ciphers/utils";

/** Trusted launcher env carrying the per-turn nonce (only together with the tool policy). */
export const E1_TURN_NONCE_ENV = "WINGMAN_E1_TURN_NONCE";
export const E1_TURN_EVIDENCE_FILE = "e1-turn-evidence.json";
export const E1_TURN_EVIDENCE_MAX_BYTES = 4096;
/** Domain label opening the MAC input (JSON escapes control characters, so the 0x00 separator is unambiguous). */
const MAC_DOMAIN = "wingman-e1-turn-evidence/v1";

const HEX64 = /^[0-9a-f]{64}$/;
const STOP_REASONS: ReadonlySet<string> = new Set(["stop", "length", "toolUse", "error", "aborted", "pending"]);
const KEYS = ["completed", "final_seq", "final_stop_reason", "final_tool_calls", "mac", "pre_read_text", "read_ok_seq", "session_id", "v"];

export interface E1TurnEvidenceFields {
  v: 1;
  session_id: string;
  completed: true;
  /** Sequence number of the first thread read whose tool result reported HTTP 2xx; null if none. */
  read_ok_seq: number | null;
  /** Sequence number, stop reason and tool-call count of the last assistant message. */
  final_seq: number;
  final_stop_reason: string;
  final_tool_calls: number;
  /** True if non-blank assistant text was produced before the successful read (it is part of the posted reply). */
  pre_read_text: boolean;
}

export interface E1TurnEvidence extends E1TurnEvidenceFields {
  mac: string;
}

export type E1TurnEvidenceRefusal =
  | "missing" | "not_regular" | "owner" | "mode" | "size" | "invalid"
  | "session" | "no_read" | "order" | "stop_reason" | "tool_calls" | "mac";

export function isE1TurnNonce(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

export function newE1TurnNonce(): string {
  return bytesToHex(randomBytes(32));
}

/**
 * HMAC-SHA256(nonce, JSON([domain, ...fields in fixed order]) || 0x00 || UTF-8(trim(replyText))). The reply text is what the executor reads:
 * all assistant text of the turn, concatenated, trimmed.
 */
export function computeE1TurnMac(nonceHex: string, fields: E1TurnEvidenceFields, replyText: string): string {
  if (!isE1TurnNonce(nonceHex)) throw new Error("Invalid E1 turn nonce");
  const encoder = new TextEncoder();
  const head = encoder.encode(JSON.stringify([
    MAC_DOMAIN, fields.v, fields.session_id, fields.completed, fields.read_ok_seq, fields.final_seq, fields.final_stop_reason,
    fields.final_tool_calls, fields.pre_read_text,
  ]));
  const text = encoder.encode(replyText.trim());
  const message = new Uint8Array(head.length + 1 + text.length);
  message.set(head, 0);
  message.set(text, head.length + 1);
  return bytesToHex(hmac(sha256, hexToBytes(nonceHex), message));
}

/** Writes the evidence once: exclusive no-follow 0600 temp file, then a hard link that fails if the file exists. */
export function writeE1TurnEvidenceOnce(dir: string, evidence: E1TurnEvidence): void {
  const temp = join(dir, `.${E1_TURN_EVIDENCE_FILE}.${bytesToHex(randomBytes(16))}.tmp`);
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, JSON.stringify(evidence));
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, join(dir, E1_TURN_EVIDENCE_FILE));
  } finally {
    unlinkSync(temp);
  }
}

const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function parseEvidence(raw: string): E1TurnEvidence | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== KEYS.join(",")) return null;
  if (record.v !== 1 || typeof record.session_id !== "string" || record.completed !== true) return null;
  if (record.read_ok_seq !== null && !isSeq(record.read_ok_seq)) return null;
  if (!isSeq(record.final_seq) || !isSeq(record.final_tool_calls) || typeof record.pre_read_text !== "boolean") return null;
  if (typeof record.final_stop_reason !== "string" || !STOP_REASONS.has(record.final_stop_reason)) return null;
  if (typeof record.mac !== "string" || !HEX64.test(record.mac)) return null;
  return record as unknown as E1TurnEvidence;
}

type E1TurnEvidenceVerdict = { ok: true } | { ok: false; reason: E1TurnEvidenceRefusal };

/**
 * Accepts only a completed turn of this session whose last assistant message stopped normally with no tool call after
 * a successful thread read, and whose MAC matches the exact reply text. Reads with O_NOFOLLOW and checks the opened file.
 * Never throws: any unexpected error is a refusal.
 */
export function verifyE1TurnEvidence(input: { dir: string; sessionId: string; nonceHex: string; replyBody: string }): E1TurnEvidenceVerdict {
  try {
    return verifyUnchecked(input);
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

function verifyUnchecked(input: { dir: string; sessionId: string; nonceHex: string; replyBody: string }): E1TurnEvidenceVerdict {
  let raw: string;
  let fd: number;
  try {
    fd = openSync(join(input.dir, E1_TURN_EVIDENCE_FILE), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ELOOP" ? "not_regular" : "missing" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: "not_regular" };
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return { ok: false, reason: "owner" };
    if ((stat.mode & 0o777) !== 0o600) return { ok: false, reason: "mode" };
    if (stat.size > E1_TURN_EVIDENCE_MAX_BYTES) return { ok: false, reason: "size" };
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  if (Buffer.byteLength(raw) > E1_TURN_EVIDENCE_MAX_BYTES) return { ok: false, reason: "size" };
  const evidence = parseEvidence(raw);
  if (!evidence) return { ok: false, reason: "invalid" };
  if (!equalBytes(hexToBytes(computeE1TurnMac(input.nonceHex, evidence, input.replyBody)), hexToBytes(evidence.mac))) return { ok: false, reason: "mac" };
  if (evidence.session_id !== input.sessionId) return { ok: false, reason: "session" };
  if (evidence.read_ok_seq === null) return { ok: false, reason: "no_read" };
  if (evidence.final_seq <= evidence.read_ok_seq) return { ok: false, reason: "order" };
  if (evidence.final_stop_reason !== "stop") return { ok: false, reason: "stop_reason" };
  if (evidence.final_tool_calls !== 0) return { ok: false, reason: "tool_calls" };
  return { ok: true };
}
