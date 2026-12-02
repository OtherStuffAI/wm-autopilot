import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getPublicKey, nip19 } from "nostr-tools";
import {
  PAYLOAD_CODECS,
  assertClearFieldsOnly,
  assertE1PilotFamily,
  buildDocumentContentV1,
  decodeDocumentPayload,
  decodeMessagePayload,
  decodeTaskPayload,
  encodeDocumentPayload,
  encodeMessagePayload,
  encodeTaskPayload,
  verifyExplicitMentionAddressing,
} from "./e1-private-payloads.ts";
import { E1_ERROR_CODES, E1Error, hexToBytes } from "./workspace-e1.ts";

const BOT_PK = getPublicKey(hexToBytes("2222222222222222222222222222222222222222222222222222222222222222"));
const BOT_NPUB = nip19.npubEncode(BOT_PK);

describe("e1-private-payloads-v1 codecs and explicit_mention addressing", () => {
  test("byte-matches authoritative sol-enc-pilot v1 fixtures for message, task, and document", () => {
    const fixture = JSON.parse(
      // Repo-local copy of sol-enc-pilot tests/fixtures/e1-private-payloads-v1.json (sha256 7689cd74…36e7).
      readFileSync(join(import.meta.dir, "__fixtures__", "e1-private-payloads-v1.json"), "utf8"),
    ) as { message: string; task: string; document: string };

    const msgObj = decodeMessagePayload(new TextEncoder().encode(fixture.message));
    const reEncodedMsg = new TextDecoder().decode(encodeMessagePayload(msgObj));
    expect(reEncodedMsg).toBe(fixture.message);

    const taskObj = decodeTaskPayload(new TextEncoder().encode(fixture.task));
    const reEncodedTask = new TextDecoder().decode(encodeTaskPayload(taskObj));
    expect(reEncodedTask).toBe(fixture.task);

    const docObj = decodeDocumentPayload(new TextEncoder().encode(fixture.document));
    const reEncodedDoc = new TextDecoder().decode(encodeDocumentPayload(docObj));
    expect(reEncodedDoc).toBe(fixture.document);
  });

  test("rejects unsupported families, extra keys, wrong version, raw doc body, and clear fields", () => {
    expect(() => assertE1PilotFamily("file")).toThrow(E1Error);
    expect(() => assertE1PilotFamily("thread")).toThrow(E1Error);

    expect(() =>
      decodeMessagePayload(new TextEncoder().encode(JSON.stringify({
        v: 2, family: "message", body: "x", mentions: [], thread_title: "", metadata: {},
      }))),
    ).toThrow(E1Error);

    expect(() =>
      decodeMessagePayload(new TextEncoder().encode(JSON.stringify({
        v: 1, family: "message", body: "x", mentions: [], thread_title: "", metadata: {}, extra: 1,
      }))),
    ).toThrow(E1Error);

    expect(() =>
      encodeDocumentPayload({ title: "Doc", body: "raw text without document_content_v1", mentions: [], metadata: {} }),
    ).toThrow(E1Error);

    expect(() =>
      assertClearFieldsOnly("message", { client_request_id: "1", e1: {}, body: "leaked plaintext" }),
    ).toThrow(E1Error);

    expect(() =>
      assertClearFieldsOnly("task", { state: "in_progress", e1: {}, title: "leaked title" }),
    ).toThrow(E1Error);

    expect(() =>
      assertClearFieldsOnly("document", { row_version: 1, e1: {}, summary: "leaked summary" }),
    ).toThrow(E1Error);

    // Valid clear fields pass (exact NStack ENC-03 encrypted-write allowlists)
    expect(() => assertClearFieldsOnly("message", { expected_policy_generation: 1, thread_id: "t", e1: {} })).not.toThrow();
    expect(() => assertClearFieldsOnly("task", { expected_policy_generation: 1, state: "review", e1: {} })).not.toThrow();
    expect(() => assertClearFieldsOnly("document", { expected_policy_generation: 1, lease_token: "l", e1: {} })).not.toThrow();
    // Fields NStack rejects on encrypted writes are refused locally before any request
    expect(() => assertClearFieldsOnly("message", { client_request_id: "1", e1: {} })).toThrow(E1Error);
    expect(() => assertClearFieldsOnly("task", { row_version: 2, e1: {} })).toThrow(E1Error);
  });

  test("verifyExplicitMentionAddressing requires visible tag in body AND structured agent mention; rejects metadata/title/label smuggling", () => {
    const tag = `@[Bot](mention:agent:${BOT_NPUB})`;
    const valid = PAYLOAD_CODECS.message.encode({
      body: `Hello ${tag} please check`,
      mentions: [{ type: "agent", npub: BOT_NPUB, label: "Bot" }],
      thread_title: "Work",
      metadata: {},
    });
    expect(verifyExplicitMentionAddressing({ family: "message", plaintextBytes: valid, recipientPubkeyHex: BOT_PK }).ok).toBe(true);

    // Tag smuggled ONLY in metadata -> REJECTED (even though full JSON contains the tag string!)
    const metadataSmuggled = PAYLOAD_CODECS.message.encode({
      body: "Ordinary message with no tag",
      mentions: [{ type: "agent", npub: BOT_NPUB, label: "Bot" }],
      thread_title: "",
      metadata: { hidden: tag },
    });
    expect(verifyExplicitMentionAddressing({ family: "message", plaintextBytes: metadataSmuggled, recipientPubkeyHex: BOT_PK }).ok).toBe(false);

    // Tag smuggled ONLY in thread_title -> REJECTED
    const titleSmuggled = PAYLOAD_CODECS.message.encode({
      body: "Ordinary message",
      mentions: [{ type: "agent", npub: BOT_NPUB, label: "Bot" }],
      thread_title: `Title ${tag}`,
      metadata: {},
    });
    expect(verifyExplicitMentionAddressing({ family: "message", plaintextBytes: titleSmuggled, recipientPubkeyHex: BOT_PK }).ok).toBe(false);

    // Tag smuggled ONLY in mention label -> REJECTED
    const labelSmuggled = PAYLOAD_CODECS.message.encode({
      body: "Ordinary message",
      mentions: [{ type: "agent", npub: BOT_NPUB, label: tag }],
      thread_title: "",
      metadata: {},
    });
    expect(verifyExplicitMentionAddressing({ family: "message", plaintextBytes: labelSmuggled, recipientPubkeyHex: BOT_PK }).ok).toBe(false);

    // Tag in body WITHOUT structured agent mention -> REJECTED
    const missingStructured = PAYLOAD_CODECS.message.encode({
      body: `Hello ${tag}`,
      mentions: [],
      thread_title: "",
      metadata: {},
    });
    expect(verifyExplicitMentionAddressing({ family: "message", plaintextBytes: missingStructured, recipientPubkeyHex: BOT_PK }).ok).toBe(false);

    // Tag in body with person mention instead of agent -> REJECTED
    const personType = PAYLOAD_CODECS.message.encode({
      body: `Hello ${tag}`,
      mentions: [{ type: "person", npub: BOT_NPUB, label: "Bot" }],
      thread_title: "",
      metadata: {},
    });
    expect(verifyExplicitMentionAddressing({ family: "message", plaintextBytes: personType, recipientPubkeyHex: BOT_PK }).ok).toBe(false);

    // Document valid mention inside document_content_v1.content_model.content
    const docValid = PAYLOAD_CODECS.document.encode({
      title: "Spec",
      body: buildDocumentContentV1(`Please review ${tag}`),
      mentions: [{ type: "agent", npub: BOT_NPUB, label: "Bot" }],
      metadata: {},
    });
    expect(verifyExplicitMentionAddressing({ family: "document", plaintextBytes: docValid, recipientPubkeyHex: BOT_PK }).ok).toBe(true);

    // Document tag only in title -> REJECTED
    const docTitleOnly = PAYLOAD_CODECS.document.encode({
      title: `Spec ${tag}`,
      body: buildDocumentContentV1("Body without mention"),
      mentions: [{ type: "agent", npub: BOT_NPUB, label: "Bot" }],
      metadata: {},
    });
    expect(verifyExplicitMentionAddressing({ family: "document", plaintextBytes: docTitleOnly, recipientPubkeyHex: BOT_PK }).ok).toBe(false);

    // Attachments blocked with 409 unsupported_crypto_capability
    try {
      encodeMessagePayload({ body: "hi", attachments: [{ id: "1" }] });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(E1Error);
      expect((error as E1Error).code).toBe(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);
      expect((error as E1Error).httpStatus).toBe(409);
    }
  });
});
