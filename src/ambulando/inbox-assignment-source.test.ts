import { describe, expect, test } from "bun:test";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import type { JsonRecord } from "../app-data/client";
import { sha256 } from "./message-source";
import { AmbulandoPersonalInboxProducer } from "./personal-inbox";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const appNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
const channelId = "22222222-2222-4222-8222-222222222222";
const messageId = "33333333-3333-4333-8333-333333333333";
const threadId = "44444444-4444-4444-8444-444444444444";
const captureId = "55555555-5555-4555-8555-555555555555";
const ownerKey = generateSecretKey();
const ownerNpub = nip19.npubEncode(getPublicKey(ownerKey));
const agentNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const agent = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const stranger = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function signedMessage(body: string): JsonRecord {
  const event = finalizeEvent({ kind: 33358, created_at: 1, content: body, tags: [
    ["protocol", "flightdeck_pg_message_instruction"], ["workspace_id", workspaceId], ["app_npub", appNpub],
    ["record_id", messageId], ["channel_id", channelId], ["thread_id", threadId], ["body_sha256", sha256(body)],
  ] }, ownerKey);
  return { id: messageId, workspace_id: workspaceId, container_id: channelId, thread_id: threadId, body, row_version: "1",
    instruction_event_json: JSON.stringify(event), created_by_actor_id: owner, updated_by_actor_id: owner, deleted_at: null,
    metadata_json: JSON.stringify({ mentions: [] }) };
}

function harness(patch: { binding?: JsonRecord; capture?: JsonRecord; message?: JsonRecord } = {}) {
  const rows: Record<string, JsonRecord> = {
    binding: { id: "binding", container_id: channelId, owner_actor_id: owner, owner_npub: ownerNpub, assigned_cos_actor_id: agent,
      assigned_cos_npub: agentNpub, assignment_revision: "2", runtime_kind: "autopilot", provisioning_state: "active",
      created_by_actor_id: owner, updated_by_actor_id: owner, deleted_at: null, ...patch.binding },
    capture: { id: captureId, container_id: channelId, source_message_id: messageId, source_thread_id: threadId, source_row_version: "1",
      processing_generation: "1", disposition: "active", active_selection_id: null, active_handoff_id: null,
      created_by_actor_id: owner, deleted_at: null, ...patch.capture },
    message: { ...signedMessage("Partner brief thoughts"), ...patch.message },
    thread: { id: threadId, workspace_id: workspaceId, container_id: channelId, source_message_id: messageId, parent_thread_id: null, deleted_at: null },
    channel: { id: channelId, workspace_id: workspaceId, kind: "system", deleted_at: null },
  };
  const client = {
    binding: { profile: "fresh_app", origin: "https://fresh.example", serviceNpub: agentNpub, connectionId: "c", workspaceId, appNpub,
      signerNpub: agentNpub, channelId, manifestVersion: "1", manifestSha256: "0".repeat(64) },
    rows: async (table: string) => (table === "inbox_bindings" ? [rows.binding] : table === "capture_items" ? [rows.capture] : []),
    row: async (table: string) => rows[{ messages: "message", threads: "thread", channels: "channel" }[table]!]!,
    request: async () => ({ workspace_id: workspaceId, app_npub: appNpub, resources: [{ id: channelId, owner_actor_id: owner }] }),
    authority: async () => [{ actor_id: owner, npub: ownerNpub, kind: "person" }, { actor_id: agent, npub: agentNpub, kind: "agent" },
      { actor_id: stranger, npub: nip19.npubEncode(getPublicKey(generateSecretKey())), kind: "person" }],
    guard: async () => {},
  };
  return new AmbulandoPersonalInboxProducer(client as any, {} as any);
}

describe("owner-assignment Inbox intake", () => {
  test("admits the owner's original signed capture for the currently assigned agent", async () => {
    const source = await harness().assignedCaptureSource(channelId, messageId);
    expect(source).toMatchObject({ intake: "inbox_assignment", messageId, channelId, threadId, rowVersion: "1",
      authorNpub: ownerNpub, recipientNpub: agentNpub, body: "Partner brief thoughts" });
    expect(source.eventId).toBe(JSON.parse(String(signedMessage("Partner brief thoughts").instruction_event_json)).id);
  });

  const refused: Array<[string, Parameters<typeof harness>[0]]> = [
    ["binding last updated by someone other than the channel owner", { binding: { updated_by_actor_id: stranger } }],
    ["binding created by someone other than the channel owner", { binding: { created_by_actor_id: stranger } }],
    ["binding claims a different owner", { binding: { owner_actor_id: stranger } }],
    ["binding assigns another agent", { binding: { assigned_cos_actor_id: stranger } }],
    ["binding is not active", { binding: { provisioning_state: "unassigned" } }],
    ["binding is pinned to cloud", { binding: { runtime_kind: "cloud" } }],
    ["binding has no runtime", { binding: { runtime_kind: null } }],
    ["capture already processed", { capture: { disposition: "processed" } }],
    ["capture awaiting its selected handoff", { capture: { active_selection_id: captureId } }],
    ["capture written by someone else", { capture: { created_by_actor_id: stranger } }],
    ["source edited since capture", { message: { row_version: "2" } }],
    ["source content no longer matches its signature", { message: { body: "Rewritten thoughts" } }],
    ["source updated by another actor", { message: { updated_by_actor_id: stranger } }],
  ];
  for (const [name, patch] of refused)
    test(`refuses when ${name}`, async () => {
      await expect(harness(patch).assignedCaptureSource(channelId, messageId)).rejects.toMatchObject({ code: "message_source_invalid" });
    });
});
