import {
  E1_ERROR_CODES,
  E1Error,
  extractVisibleAgentMentionPubkeys,
  npubToCanonicalHex,
  type E1Purpose,
} from "./workspace-e1.ts";

/**
 * Authoritative v1 private plaintext payload codecs for the isolated local pilot.
 * Mirrors Ambulando src/e1/payloads.js and
 * docs/contract/e1-private-payloads-v1.md byte-for-byte.
 */
export const E1_PILOT_FAMILIES = Object.freeze(["message", "task", "document"] as const);
export type E1PilotFamily = (typeof E1_PILOT_FAMILIES)[number];
export const E1_PRIVATE_PAYLOAD_VERSION = 1;

export interface E1StructuredMention {
  type: "agent" | "person";
  npub: string;
  label: string;
}

export interface E1MessagePayload {
  body: string;
  mentions: E1StructuredMention[];
  thread_title: string;
  metadata: Record<string, unknown>;
}

export interface E1TaskPayload {
  title: string;
  description: string;
  priority: string;
  mentions: E1StructuredMention[];
  metadata: Record<string, unknown>;
}

export interface E1DocumentPayload {
  title: string;
  body: string;
  mentions: E1StructuredMention[];
  metadata: Record<string, unknown>;
}

export const PAYLOAD_KEYS: Readonly<Record<E1PilotFamily, readonly string[]>> = Object.freeze({
  message: Object.freeze(["v", "family", "body", "mentions", "thread_title", "metadata"]),
  task: Object.freeze(["v", "family", "title", "description", "priority", "mentions", "metadata"]),
  document: Object.freeze(["v", "family", "title", "body", "mentions", "metadata"]),
});

/** Structural fields NStack accepts on encrypted writes (ENC-03 contract); everything else is plaintext leakage. */
export const CLEAR_FIELDS: Readonly<Record<E1PilotFamily, readonly string[]>> = Object.freeze({
  message: Object.freeze(["expected_policy_generation", "expected_membership_revision", "thread_id", "create_thread", "e1"]),
  task: Object.freeze(["expected_policy_generation", "expected_membership_revision", "state", "e1"]),
  document: Object.freeze(["expected_policy_generation", "expected_membership_revision", "lease_token", "e1"]),
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function jsonClone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function normalizeMentionsForEncode(value: unknown): E1StructuredMention[] {
  if (!Array.isArray(value)) return [];
  const out: E1StructuredMention[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    const type = raw.type === "agent" || raw.type === "person" ? raw.type : null;
    const npub = text(raw.npub);
    if (!type || !npub) continue;
    // Validate canonical npub before encoding.
    npubToCanonicalHex(npub);
    out.push({ type, npub, label: text(raw.label) });
  }
  return out;
}

function normalizeMentionsForDecode(value: unknown): E1StructuredMention[] {
  if (!Array.isArray(value)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 payload mentions must be an array", 422);
  }
  const out: E1StructuredMention[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 payload mention entry must be an object", 422);
    }
    const raw = entry as Record<string, unknown>;
    if (raw.type !== "agent" && raw.type !== "person") {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 payload mention type must be agent or person", 422);
    }
    if (typeof raw.npub !== "string" || typeof raw.label !== "string") {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 payload mention npub and label must be strings", 422);
    }
    npubToCanonicalHex(raw.npub);
    out.push({ type: raw.type, npub: raw.npub, label: raw.label });
  }
  return out;
}

function unsupportedCapability(message: string): E1Error {
  return new E1Error(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, message, 409);
}

export function assertE1PilotFamily(family: unknown): asserts family is E1PilotFamily {
  if (typeof family !== "string" || !(E1_PILOT_FAMILIES as readonly string[]).includes(family)) {
    throw unsupportedCapability(
      typeof family === "string" && family.trim()
        ? `Encrypted ${family} is not supported in this local pilot`
        : "Unsupported encrypted family",
    );
  }
}

export function purposeForPilotFamily(family: E1PilotFamily): E1Purpose {
  return family === "document" ? "doc-body" : "record";
}

/** Rejects any request body key outside the reviewed clear allowlist (422 plaintext_write_rejected). */
export function assertClearFieldsOnly(family: E1PilotFamily, body: Record<string, unknown> | null | undefined): void {
  const allowed = CLEAR_FIELDS[family];
  const extra = Object.keys(body ?? {}).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    throw new E1Error(
      E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED,
      `Encrypted ${family} request would send disallowed clear fields: ${extra.sort().join(", ")}`,
      422,
    );
  }
}

/** Validates stored document body JSON string (`{"format":"document_content_v1","content_model":{...}}`). */
export function parseDocumentContentV1(body: string): {
  format: "document_content_v1";
  content_model: Record<string, unknown>;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted document body must be document_content_v1 JSON", 422);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted document body must be an object", 422);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== "document_content_v1" || !obj.content_model || typeof obj.content_model !== "object" || Array.isArray(obj.content_model)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted document body requires format=document_content_v1 and content_model object", 422);
  }
  return {
    format: "document_content_v1",
    content_model: obj.content_model as Record<string, unknown>,
  };
}

export function buildDocumentContentV1(markdownContent: string): string {
  return JSON.stringify({
    format: "document_content_v1",
    content_model: {
      content: markdownContent,
      content_format: "markdown",
      content_blocks: [],
    },
  });
}

function encodeObject(family: E1PilotFamily, fields: Record<string, unknown>): Uint8Array {
  return textEncoder.encode(JSON.stringify({ v: E1_PRIVATE_PAYLOAD_VERSION, family, ...fields }));
}

function decodeObject(bytes: Uint8Array, family: E1PilotFamily): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 private payload must be valid UTF-8 JSON", 422);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 private payload must be a JSON object", 422);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== E1_PRIVATE_PAYLOAD_VERSION || obj.family !== family) {
    throw unsupportedCapability("Unsupported E1 payload version or family");
  }
  const keys = Object.keys(obj);
  const expectedKeys = PAYLOAD_KEYS[family];
  if (keys.length !== expectedKeys.length || keys.some((key) => !expectedKeys.includes(key))) {
    throw unsupportedCapability("Unsupported E1 payload fields");
  }
  if (!obj.metadata || typeof obj.metadata !== "object" || Array.isArray(obj.metadata)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 payload metadata must be a plain object", 422);
  }
  return obj;
}

export function encodeMessagePayload(input: Partial<E1MessagePayload> & { attachments?: unknown[] } = {}): Uint8Array {
  const attachments = Array.isArray(input.attachments) ? input.attachments : [];
  if (attachments.length > 0) {
    throw unsupportedCapability("Encrypted attachments are not enabled in this local pilot");
  }
  return encodeObject("message", {
    body: text(input.body),
    mentions: normalizeMentionsForEncode(input.mentions),
    thread_title: text(input.thread_title),
    metadata: jsonClone(plainObject(input.metadata)),
  });
}

export function decodeMessagePayload(bytes: Uint8Array): E1MessagePayload {
  const parsed = decodeObject(bytes, "message");
  if (typeof parsed.body !== "string" || typeof parsed.thread_title !== "string") {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 message body and thread_title must be strings", 422);
  }
  return {
    body: parsed.body,
    mentions: normalizeMentionsForDecode(parsed.mentions),
    thread_title: parsed.thread_title,
    metadata: plainObject(parsed.metadata),
  };
}

export function encodeTaskPayload(input: Partial<E1TaskPayload> = {}): Uint8Array {
  return encodeObject("task", {
    title: text(input.title),
    description: text(input.description),
    priority: text(input.priority),
    mentions: normalizeMentionsForEncode(input.mentions),
    metadata: jsonClone(plainObject(input.metadata)),
  });
}

export function decodeTaskPayload(bytes: Uint8Array): E1TaskPayload {
  const parsed = decodeObject(bytes, "task");
  if (typeof parsed.title !== "string" || typeof parsed.description !== "string" || typeof parsed.priority !== "string") {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 task title, description, and priority must be strings", 422);
  }
  return {
    title: parsed.title,
    description: parsed.description,
    priority: parsed.priority,
    mentions: normalizeMentionsForDecode(parsed.mentions),
    metadata: plainObject(parsed.metadata),
  };
}

export function encodeDocumentPayload(input: Partial<E1DocumentPayload> = {}): Uint8Array {
  const body = text(input.body);
  parseDocumentContentV1(body);
  return encodeObject("document", {
    title: text(input.title),
    body,
    mentions: normalizeMentionsForEncode(input.mentions),
    metadata: jsonClone(plainObject(input.metadata)),
  });
}

export function decodeDocumentPayload(bytes: Uint8Array): E1DocumentPayload {
  const parsed = decodeObject(bytes, "document");
  if (typeof parsed.title !== "string" || typeof parsed.body !== "string") {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "E1 document title and body must be strings", 422);
  }
  parseDocumentContentV1(parsed.body);
  return {
    title: parsed.title,
    body: parsed.body,
    mentions: normalizeMentionsForDecode(parsed.mentions),
    metadata: plainObject(parsed.metadata),
  };
}

export const PAYLOAD_CODECS = Object.freeze({
  message: { encode: encodeMessagePayload, decode: decodeMessagePayload, purpose: "record" as const },
  task: { encode: encodeTaskPayload, decode: decodeTaskPayload, purpose: "record" as const },
  document: { encode: encodeDocumentPayload, decode: decodeDocumentPayload, purpose: "doc-body" as const },
});

export type DecodedE1Payload =
  | { family: "message"; payload: E1MessagePayload }
  | { family: "task"; payload: E1TaskPayload }
  | { family: "document"; payload: E1DocumentPayload };

export function decodePilotPayload(family: string, bytes: Uint8Array): DecodedE1Payload {
  assertE1PilotFamily(family);
  if (family === "message") return { family: "message", payload: decodeMessagePayload(bytes) };
  if (family === "task") return { family: "task", payload: decodeTaskPayload(bytes) };
  return { family: "document", payload: decodeDocumentPayload(bytes) };
}

/**
 * Post-decrypt addressing verifier for `explicit_mention` (Opus R4 / Q10 + e1-private-payloads-v1.md).
 *
 * Enforces that:
 * 1. The payload strictly decodes as `e1-private-payloads-v1` for the exact family.
 * 2. The visible canonical `@[...](mention:agent:<npub>)` tag appears in the actual content body
 *    (`message.body`, `task.description`, or `document.content_model.content`) — NEVER counted when
 *    placed only inside `metadata`, `thread_title`, `title`, or `mentions[].label`.
 * 3. A matching structured `{ type: "agent", npub }` entry exists in `mentions` whose canonical
 *    bech32 decode equals `recipientPubkeyHex`.
 */
export function verifyExplicitMentionAddressing(input: {
  family: string;
  plaintextBytes: Uint8Array;
  recipientPubkeyHex: string;
}): { ok: true; decoded: DecodedE1Payload } | { ok: false; reason: string } {
  let decoded: DecodedE1Payload;
  try {
    decoded = decodePilotPayload(input.family, input.plaintextBytes);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "invalid_private_payload" };
  }

  let bodyText = "";
  let mentions: E1StructuredMention[] = [];
  if (decoded.family === "message") {
    bodyText = decoded.payload.body;
    mentions = decoded.payload.mentions;
  } else if (decoded.family === "task") {
    bodyText = decoded.payload.description;
    mentions = decoded.payload.mentions;
  } else {
    const docModel = parseDocumentContentV1(decoded.payload.body);
    bodyText = typeof docModel.content_model.content === "string" ? docModel.content_model.content : "";
    mentions = decoded.payload.mentions;
  }

  const visibleBodyPubkeys = extractVisibleAgentMentionPubkeys(bodyText);
  if (!visibleBodyPubkeys.includes(input.recipientPubkeyHex)) {
    return {
      ok: false,
      reason: "Visible canonical agent mention tag is absent from primary content body (tags in metadata/title/label do not authorize execution)",
    };
  }

  const hasStructuredAgentMention = mentions.some((mention) => {
    if (mention.type !== "agent") return false;
    try {
      return npubToCanonicalHex(mention.npub) === input.recipientPubkeyHex;
    } catch {
      return false;
    }
  });
  if (!hasStructuredAgentMention) {
    return {
      ok: false,
      reason: "Structured mentions array lacks matching agent entry for recipient pubkey",
    };
  }

  return { ok: true, decoded };
}
