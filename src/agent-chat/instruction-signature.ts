import { createHash } from 'node:crypto';
import { nip19, verifyEvent, type Event as NostrEvent } from 'nostr-tools';

const AGENT_INSTRUCTION_SIGNATURE_PROTOCOL = 'flightdeck_pg_message_instruction';
const AGENT_INSTRUCTION_SIGNATURE_KIND = 33358;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function getOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export function getNostrTagValue(event: NostrEvent, tagName: string): string | null {
  const tag = event.tags.find((entry) => entry[0] === tagName);
  return getOptionalText(tag?.[1]);
}

export function isNostrEventLike(value: unknown): value is NostrEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<NostrEvent>;
  return typeof candidate.id === 'string'
    && typeof candidate.pubkey === 'string'
    && typeof candidate.created_at === 'number'
    && typeof candidate.kind === 'number'
    && Array.isArray(candidate.tags)
    && typeof candidate.content === 'string'
    && typeof candidate.sig === 'string';
}

export function verifyFlightDeckPgInstructionSignature(input: {
  signature: unknown;
  body: string;
  actorNpub: string | null;
  workspaceId: string | null;
  channelId: string | null;
  threadId: string | null;
}): { ok: boolean; reason: string; signerNpub: string | null } {
  const wrapper = input.signature && typeof input.signature === 'object' && !Array.isArray(input.signature)
    ? input.signature as Record<string, unknown>
    : null;
  if (!wrapper) {
    return { ok: false, reason: 'missing_instruction_signature', signerNpub: null };
  }
  const event = isNostrEventLike(wrapper.nostr_event) ? wrapper.nostr_event : null;
  if (!event) {
    return { ok: false, reason: 'invalid_instruction_signature_event', signerNpub: null };
  }
  const signerNpub = nip19.npubEncode(event.pubkey);
  const bodySha256 = sha256Hex(input.body);
  if (wrapper.version !== 1) {
    return { ok: false, reason: 'unsupported_instruction_signature_version', signerNpub };
  }
  if (event.kind !== AGENT_INSTRUCTION_SIGNATURE_KIND) {
    return { ok: false, reason: 'invalid_instruction_signature_kind', signerNpub };
  }
  if (getNostrTagValue(event, 'protocol') !== AGENT_INSTRUCTION_SIGNATURE_PROTOCOL) {
    return { ok: false, reason: 'invalid_instruction_signature_protocol', signerNpub };
  }
  if (!verifyEvent(event)) {
    return { ok: false, reason: 'invalid_instruction_signature', signerNpub };
  }
  if (event.content !== input.body) {
    return { ok: false, reason: 'instruction_body_mismatch', signerNpub };
  }
  if (wrapper.body_sha256 !== bodySha256 || getNostrTagValue(event, 'body_sha256') !== bodySha256) {
    return { ok: false, reason: 'instruction_body_hash_mismatch', signerNpub };
  }
  if (!input.actorNpub || signerNpub !== input.actorNpub || wrapper.signer_npub !== input.actorNpub) {
    return { ok: false, reason: 'instruction_signer_mismatch', signerNpub };
  }
  if (input.workspaceId && getNostrTagValue(event, 'workspace_id') !== input.workspaceId) {
    return { ok: false, reason: 'instruction_workspace_mismatch', signerNpub };
  }
  if (input.channelId && getNostrTagValue(event, 'channel_id') !== input.channelId) {
    return { ok: false, reason: 'instruction_channel_mismatch', signerNpub };
  }
  const signatureThreadId = getNostrTagValue(event, 'thread_id');
  if (signatureThreadId && input.threadId && signatureThreadId !== input.threadId) {
    return { ok: false, reason: 'instruction_thread_mismatch', signerNpub };
  }
  return { ok: true, reason: 'verified', signerNpub };
}

