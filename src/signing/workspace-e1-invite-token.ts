/**
 * Decoder for the out-of-band encrypted-workspace invite token `wm-e1-invite` v1
 * (`docs/contract/e1-invite-token-v1.md`, vendored verbatim from the Flight Deck web pilot).
 *
 * The token only carries an existing invite anchor's pins and its HMAC binding secret; it adds no
 * cryptography. It is consumed by the owner-authorised control plane only, never via chat or a
 * model. The returned `inviteSecret` must be wiped by the caller as soon as the RP is built.
 */

export const E1_INVITE_TOKEN_LABEL = "wm-e1-invite";
export const E1_INVITE_TOKEN_VERSION = "1";
const MAX_TOKEN_CHARS = 2048;
const BASE64URL_NOPAD = /^[A-Za-z0-9_-]+$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export class E1InviteTokenError extends Error {
  readonly code = "invalid_invite_token";
}

export interface E1InviteToken {
  /** `""` or an origin; never used as a fetch target (it must match an existing trusted subscription). */
  towerOrigin: string;
  workspaceId: string;
  inviterPubkey: string;
  anchorEventId: string;
  epochManifestDigest: string;
  keyCommitment: string;
  inviteSecret: Uint8Array;
}

function fail(message: string): never {
  throw new E1InviteTokenError(message);
}

function base64UrlBytes(value: string, field: string, length: number): Uint8Array {
  if (!BASE64URL_NOPAD.test(value)) fail(`${field} must be unpadded base64url`);
  const bytes = new Uint8Array(Buffer.from(value, "base64url"));
  if (bytes.length !== length || Buffer.from(bytes).toString("base64url") !== value) fail(`${field} must encode exactly ${length} bytes`);
  return bytes;
}

function validateOrigin(value: string): string {
  if (value === "") return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail("tower_base_url must be an origin");
  }
  if (url.origin !== value) fail("tower_base_url must be an origin only (no credentials, path, query or fragment)");
  if (url.protocol === "https:") return value;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return value;
  return fail("tower_base_url must be https, or http on loopback");
}

export function decodeE1InviteToken(token: string): E1InviteToken {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_CHARS || !BASE64URL_NOPAD.test(token)) {
    fail("token must be unpadded base64url of at most 2048 characters");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(token, "base64url")));
  } catch {
    fail("token is not a UTF-8 JSON array");
  }
  if (!Array.isArray(parsed) || parsed.length !== 9 || parsed.some((entry) => typeof entry !== "string")) {
    fail("token must be a JSON array of exactly 9 strings");
  }
  const [label, version, origin, workspaceId, inviterPubkey, anchorEventId, epochManifestDigest, keyCommitment, secret] = parsed as string[];
  if (label !== E1_INVITE_TOKEN_LABEL) fail("token label mismatch");
  if (version !== E1_INVITE_TOKEN_VERSION) fail("unsupported token version");
  if (!UUID_V4.test(workspaceId!)) fail("workspace_id must be a lowercase UUIDv4");
  for (const [field, value] of [["inviter_pubkey", inviterPubkey], ["anchor_event_id", anchorEventId], ["epoch_manifest_digest", epochManifestDigest]] as const) {
    if (!HEX64.test(value!)) fail(`${field} must be 64 lowercase hex`);
  }
  base64UrlBytes(keyCommitment!, "key_commitment", 32);
  return {
    towerOrigin: validateOrigin(origin!),
    workspaceId: workspaceId!,
    inviterPubkey: inviterPubkey!,
    anchorEventId: anchorEventId!,
    epochManifestDigest: epochManifestDigest!,
    keyCommitment: keyCommitment!,
    inviteSecret: base64UrlBytes(secret!, "invite_secret", 32),
  };
}
