import { getPublicKey, nip19, type Event } from "nostr-tools";
import {
  buildInstructionManifestJ,
  buildWriteManifestJ,
  canonicalizeInstructionRecipients,
  computeCapabilitySetDigest,
  encodeBase64Url,
  hexToBytes,
  parsePolicyManifestEvent,
  randomUuidV4,
  signE1Event,
  verifyWriteManifestEvent,
} from "../crypto/workspace-e1.ts";
import { E1WorkspaceKeyring } from "../crypto/workspace-e1-keyring.ts";
import { encodeMessagePayload } from "../crypto/e1-private-payloads.ts";

/**
 * Test support for E1 runtime integration tests. `startNStackDouble` is an IN-MEMORY HTTP DOUBLE of
 * the NStack ENC-03 routes the runtime uses (state, instructions, revisions, messages, receipts); it
 * is not the disposable Tower stack and does not verify NIP-98 or ACLs beyond configured membership.
 */

export const OWNER_SK = hexToBytes("1111111111111111111111111111111111111111111111111111111111111111");
export const BOT_SK = hexToBytes("2222222222222222222222222222222222222222222222222222222222222222");
export const OWNER_PK = getPublicKey(OWNER_SK);
export const BOT_PK = getPublicKey(BOT_SK);
export const OWNER_NPUB = nip19.npubEncode(OWNER_PK);
export const BOT_NPUB = nip19.npubEncode(BOT_PK);
export const WS_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const CHAN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const SCOPE_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

export async function createOwnerWorkspace(nowSeconds: number) {
  const ownerRing = new E1WorkspaceKeyring();
  const init = await ownerRing.initializeEncryptedWorkspace({
    workspace_uuid: WS_ID,
    issuerSecretKey: OWNER_SK,
    capability_set_digest: await computeCapabilitySetDigest([
      ["autopilot-local", "document", "1", "2", "16777216", "enabled"],
      ["autopilot-local", "message", "1", "2", "262144", "enabled"],
      ["autopilot-local", "task", "1", "2", "262144", "enabled"],
    ]),
    createdAt: nowSeconds,
  });
  const invite = ownerRing.createInviteAnchor({
    workspace_uuid: WS_ID,
    inviterSecretKey: OWNER_SK,
    anchor_mode: "known_recipient",
    binding_mode: "oob_secret_hmac",
    recipient_pubkey: BOT_PK,
    createdAt: nowSeconds,
  });
  return { ownerRing, init, invite };
}

export async function createOwnerMentionMessage(ownerRing: E1WorkspaceKeyring, body: string, nowSeconds: number, threadUuid = "") {
  const recordUuid = randomUuidV4();
  const revisionWriteUuid = randomUuidV4();
  const enc = await ownerRing.encryptWithActiveEpoch({
    workspace_uuid: WS_ID, app_namespace: "flightdeck", family: "message", record_uuid: recordUuid,
    revision_write_uuid: revisionWriteUuid, purpose: "record", channel_uuid: CHAN_ID, thread_uuid: threadUuid,
    scope_uuid: SCOPE_ID, parent_family: "", parent_record_uuid: "", thread_mode: threadUuid ? "reply" : "none",
    plaintext: encodeMessagePayload({ body, mentions: [{ type: "agent", npub: BOT_NPUB, label: "PilotBot" }], thread_title: "", metadata: {} }),
  });
  const mEvent = signE1Event("nstack-write-v1", buildWriteManifestJ({
    header: enc.header, content_digest: enc.contentDigest, author_pubkey: OWNER_PK, previous_revision_id: "",
    base_row_version: "", operation: "create", operation_uuid: randomUuidV4(), attachment_refs: [], notify_pubkeys: [],
  }), OWNER_SK, nowSeconds);
  const instructionUuid = randomUuidV4();
  const iEvent = signE1Event("nstack-instruction-v2", buildInstructionManifestJ({
    workspace_uuid: WS_ID, app_namespace: "flightdeck", family: "message", record_uuid: recordUuid,
    revision_write_uuid: revisionWriteUuid, channel_uuid: CHAN_ID, thread_uuid: threadUuid, scope_uuid: SCOPE_ID,
    parent_family: "", parent_record_uuid: "", thread_mode: threadUuid ? "reply" : "none", author_pubkey: OWNER_PK,
    recipients: canonicalizeInstructionRecipients([["agent", BOT_PK, "explicit_mention", ""]]),
    instruction_uuid: instructionUuid, operation_uuid: randomUuidV4(), policy_generation: enc.header.policy_generation,
    epoch: enc.header.epoch, key_id: enc.header.key_id, content_digest: enc.contentDigest, m_event_id: mEvent.id,
    created_seconds: String(nowSeconds), expires_seconds: String(nowSeconds + 3600), parent_instruction_uuid: "", trigger_revision: "",
  }), OWNER_SK, nowSeconds);
  return { recordUuid, revisionWriteUuid, instructionUuid, enc, mEvent, iEvent, containerB64: encodeBase64Url(enc.containerBytes) };
}

export interface NStackDoubleState {
  mode: string;
  policyGeneration: number;
  policyEventId: string;
  members: string[];
  stateFailure: number | null;
  instructions: any[];
  revisions: Map<string, any[]>;
  messages: any[];
  receipts: Map<string, any>;
  writes: Array<{ path: string; bodyText: string }>;
  requests: Array<{ method: string; path: string; cursor?: string | null }>;
  capabilities: string[] | null;
  pageLimit: number;
  activeEpoch: number;
  epochs: Event[];
  policyEvent: Event | null;
  /** Ordered signed policy chain served as `policies` (Tower returns generation 1 ascending). */
  policies: Event[];
  grants: Event[];
  anchors: Map<string, Event>;
  proofs: Event[];
  /** Accept the next RP but answer 503 (lost ack). */
  dropNextProofAck: boolean;
  /** Legacy agent-inbox access profile for the bot (standard workspaces only). */
  notificationProfile: string | null;
}

const MESSAGE_WRITE_FIELDS = new Set(["e1", "expected_policy_generation", "expected_membership_revision", "thread_id", "create_thread"]);

export function startNStackDouble(initial: { policyEventId: string; members: string[] }) {
  const state: NStackDoubleState = {
    mode: "encrypted_active", policyGeneration: 1, policyEventId: initial.policyEventId, members: [...initial.members],
    stateFailure: null, instructions: [], revisions: new Map(), messages: [], receipts: new Map(), writes: [], requests: [],
    capabilities: ["flightdeck_pg_v1", "workspace_e1_v1"], pageLimit: 100, activeEpoch: 1, epochs: [], policyEvent: null, policies: [], grants: [],
    anchors: new Map(), proofs: [], dropNextProofAck: false, notificationProfile: null,
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      state.requests.push({ method: req.method, path, cursor: url.searchParams.get("cursor") });
      if (!req.headers.get("authorization")?.startsWith("Nostr ")) return Response.json({ error: "nip98 required" }, { status: 401 });
      const base = `/api/v4/flightdeck-pg/workspaces/${WS_ID}`;
      if (req.method === "GET" && path === `${base}/encryption/state`) {
        if (state.stateFailure) return Response.json({ error: "unavailable", code: "state_unavailable" }, { status: state.stateFailure });
        return Response.json({
          mode: state.mode, policy_generation: state.policyGeneration, policy_event_id: state.policyEventId, active_epoch: state.activeEpoch,
          epoch_event_id: null, key_id: null, membership_revision: 1, current_member_pubkeys: [...state.members].sort(),
          epochs: state.epochs, policy_event: state.policyEvent, policies: state.policies,
        });
      }
      if (req.method === "GET" && path === "/api/v4/flightdeck-pg/service") {
        return Response.json(state.capabilities ? { capabilities: state.capabilities } : { service: {} });
      }
      const anchorMatch = path.match(new RegExp(`^${base}/encryption/invite-anchors/([0-9a-f]{64})$`));
      if (req.method === "GET" && anchorMatch) {
        const anchor = state.members.includes(BOT_PK) ? state.anchors.get(anchorMatch[1]!) : undefined;
        return anchor ? Response.json({ anchor_event: anchor }) : Response.json({ error: "invite anchor not found", code: "invite_anchor_not_found" }, { status: 404 });
      }
      if (req.method === "POST" && path === `${base}/encryption/recipient-proofs`) {
        if (!state.members.includes(BOT_PK)) return Response.json({ error: "not a member", code: "recipient_not_workspace_member" }, { status: 403 });
        const proof = (await req.json() as { proof_event: Event }).proof_event;
        const replayed = state.proofs.some((existing) => existing.id === proof.id);
        if (!replayed) state.proofs.push(proof);
        if (state.dropNextProofAck) {
          state.dropNextProofAck = false;
          return Response.json({ error: "upstream timeout" }, { status: 503 });
        }
        return Response.json({ proof_event: proof, created: !replayed, replayed }, { status: replayed ? 200 : 201 });
      }
      if (req.method === "GET" && path === `${base}/encryption/grants`) {
        return Response.json({ grants: state.grants });
      }
      if (req.method === "GET" && path === `${base}/encryption/instructions`) {
        // Opaque keyset-style cursor over the admitted list (base64url offset), like NStack's.
        const visible = state.members.includes(BOT_PK) ? state.instructions : [];
        const raw = url.searchParams.get("cursor");
        const offset = raw ? Number(Buffer.from(raw, "base64url").toString("utf8")) : 0;
        if (raw && !Number.isSafeInteger(offset)) return Response.json({ error: "bad cursor", code: "validation_error" }, { status: 400 });
        const limit = Math.min(Number(url.searchParams.get("limit") || 50), state.pageLimit);
        const slice = visible.slice(offset, offset + limit);
        const next = offset + limit < visible.length ? Buffer.from(String(offset + limit)).toString("base64url") : null;
        return Response.json({ instructions: slice, next_cursor: next });
      }
      const revisionMatch = path.match(new RegExp(`^${base}/encryption/revisions/(message|task|document)/([0-9a-f-]{36})$`));
      if (req.method === "GET" && revisionMatch) {
        if (!state.members.includes(BOT_PK)) return Response.json({ error: "record not found", code: "record_not_found" }, { status: 404 });
        return Response.json({ revisions: state.revisions.get(revisionMatch[2]!) ?? [] });
      }
      if (path === `${base}/channels/${CHAN_ID}/messages`) {
        if (req.method === "GET") return Response.json({ messages: state.messages, next_cursor: null });
        const bodyText = await req.text();
        state.writes.push({ path, bodyText });
        const body = JSON.parse(bodyText);
        const extra = Object.keys(body).filter((key) => !MESSAGE_WRITE_FIELDS.has(key));
        if (extra.length) return Response.json({ error: `plaintext fields: ${extra}`, code: "plaintext_write_rejected" }, { status: 422 });
        // Like Tower: a write must name the current policy generation.
        if (body.expected_policy_generation !== state.policyGeneration) {
          return Response.json({ error: "policy generation changed", code: "authority_changed" }, { status: 409 });
        }
        const m = body.e1.m_event as Event;
        const manifest = verifyWriteManifestEvent(m);
        const receipt = {
          status: "accepted", operation_uuid: manifest.operation_uuid, record_uuid: manifest.header.record_uuid,
          revision_write_uuid: manifest.header.revision_write_uuid, m_event_id: m.id, replayed: false,
        };
        state.receipts.set(receipt.operation_uuid, receipt);
        return Response.json({ message: { id: manifest.header.record_uuid }, e1_receipts: { content: receipt } }, { status: 201 });
      }
      const receiptMatch = path.match(new RegExp(`^${base}/encryption/receipts/([0-9a-f-]{36})$`));
      if (req.method === "GET" && receiptMatch) {
        const receipt = state.receipts.get(receiptMatch[1]!);
        return receipt ? Response.json({ content_receipt: receipt, instruction_receipt: null }) : Response.json({ error: "receipt not found", code: "receipt_not_found" }, { status: 404 });
      }
      if (path.startsWith(`${base}/agent-notifications`)) {
        // Like Tower's workspace-e1-guard: an encrypted workspace refuses every legacy inbox write.
        if (req.method !== "GET" && state.mode !== "standard") {
          return Response.json({ error: "Encrypted workspaces do not support this route", code: "unsupported_crypto_capability" }, { status: 409 });
        }
        const floorAt = new Date(Date.now() - 60_000).toISOString();
        if (path === `${base}/agent-notifications/access-profile`) {
          if (req.method === "PUT") state.notificationProfile = "notification_only";
          return Response.json({ actor_npub: BOT_NPUB, profile: state.notificationProfile });
        }
        if (req.method === "POST" && path === `${base}/agent-notifications/subscriptions`) {
          return Response.json({ recipient_npub: BOT_NPUB, created: true, subscription: { id: "tower-sub", consumer_id: "c", floor_at: floorAt, policy_version: 1, acked_through_seq: 0 }, cursor: "tower-sub~c0" }, { status: 201 });
        }
        if (req.method === "GET" && path === `${base}/agent-notifications`) {
          return Response.json({ subscription_id: "tower-sub", notifications: [], next_cursor: "tower-sub~c0", has_more: false });
        }
      }
      return Response.json({ error: "not found", code: "not_found" }, { status: 404 });
    },
  });
  return { state, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** Publishes an owner-authored encrypted mention as NStack would: message row, revision and admitted min-ref. */
export function admitOwnerMessage(state: NStackDoubleState, message: Awaited<ReturnType<typeof createOwnerMentionMessage>>) {
  const revision = {
    family: "message", record_id: message.recordUuid, revision_write_uuid: message.revisionWriteUuid, channel_id: CHAN_ID,
    scope_id: SCOPE_ID, thread_id: null, content_digest: message.enc.contentDigest, m_event: message.mEvent, container_b64url: message.containerB64,
  };
  state.revisions.set(message.recordUuid, [revision]);
  state.messages.push({ id: message.recordUuid, workspace_id: WS_ID, channel_id: CHAN_ID, thread_id: null,
    metadata: { e1: { v: 1, family: "message", m_event: message.mEvent, container_b64url: message.containerB64 } } });
  state.instructions.push({
    instruction_uuid: message.instructionUuid, status: "admitted", family: "message", record_id: message.recordUuid,
    revision_write_uuid: message.revisionWriteUuid, channel_id: CHAN_ID, scope_id: SCOPE_ID, thread_id: null,
    content_digest: message.enc.contentDigest, author_pubkey: OWNER_PK, i_event: message.iEvent, m_event: message.mEvent,
    container_ref: { kind: "inline" },
  });
}

/**
 * Publishes a committed owner policy change as NStack would after accepting it: the policy joins the
 * ordered chain and becomes the head, a new epoch event joins the epochs, and grants are served.
 */
export function publishPolicyChange(state: NStackDoubleState, change: { policyEvent: Event; epochEvent: Event | null; grantEvents: readonly Event[] }) {
  const policy = parsePolicyManifestEvent(change.policyEvent);
  state.policies.push(change.policyEvent);
  state.policyEvent = change.policyEvent;
  state.policyEventId = change.policyEvent.id;
  state.policyGeneration = Number(policy.generation);
  state.mode = policy.mode;
  state.activeEpoch = Number(policy.active_epoch);
  if (change.epochEvent) state.epochs.push(change.epochEvent);
  state.grants.push(...change.grantEvents);
}

/** OpenAI-compatible streaming model double that answers every chat turn with `reply` (no tool calls). */
export function startReplyModelDouble(reply: string) {
  const requests: unknown[] = [];
  const base = { id: "x", object: "chat.completion.chunk", created: 0, model: "probe" };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/chat/completions")) return Response.json({ data: [{ id: "probe" }] });
      requests.push(await req.json());
      const chunk = { ...base, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { requests, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
