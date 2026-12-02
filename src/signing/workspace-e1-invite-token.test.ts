import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeE1InviteToken, E1InviteTokenError } from "./workspace-e1-invite-token";

// Verbatim copy of the Flight Deck web pilot vector tests/fixtures/e1-invite-token-v1.json (sha256 82e0af8f…0bd9).
const vector = JSON.parse(readFileSync(join(import.meta.dir, "__fixtures__", "e1-invite-token-v1.json"), "utf8"));

describe("wm-e1-invite v1 token", () => {
  test("decodes the published vector exactly", () => {
    const decoded = decodeE1InviteToken(vector.encoded);
    expect(decoded).toMatchObject({
      towerOrigin: vector.token.tower_base_url,
      workspaceId: vector.token.workspace_id,
      inviterPubkey: vector.token.inviter_pubkey,
      anchorEventId: vector.token.anchor_event_id,
      epochManifestDigest: vector.token.epoch_manifest_digest,
      keyCommitment: vector.token.key_commitment,
    });
    expect(Buffer.from(decoded.inviteSecret).toString("base64url")).toBe(vector.token.invite_secret_b64url);
    expect(Buffer.from(vector.encoded, "base64url").toString("utf8")).toBe(vector.json);
    expect(vector.fragment).toBe(`#e1-invite=${vector.encoded}`);
  });

  test("rejects every named negative", () => {
    for (const [name, token] of Object.entries(vector.named_negatives as Record<string, string>)) {
      expect(() => decodeE1InviteToken(token), name).toThrow(E1InviteTokenError);
    }
  });

  test("accepts an empty or loopback origin and rejects oversize tokens", () => {
    const fields = JSON.parse(vector.json) as string[];
    const encode = (origin: string) => Buffer.from(JSON.stringify([...fields.slice(0, 2), origin, ...fields.slice(3)])).toString("base64url");
    expect(decodeE1InviteToken(encode("")).towerOrigin).toBe("");
    expect(decodeE1InviteToken(encode("http://127.0.0.1:47911")).towerOrigin).toBe("http://127.0.0.1:47911");
    expect(() => decodeE1InviteToken(encode("https://user:pw@tower.example"))).toThrow(E1InviteTokenError);
    expect(() => decodeE1InviteToken("A".repeat(2049))).toThrow(E1InviteTokenError);
  });
});
