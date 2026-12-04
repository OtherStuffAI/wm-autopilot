import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip19,
} from "nostr-tools";
import { verifyMessageSource, sha256 } from "./message-source";
import type { AppRuntimeBinding, JsonRecord } from "../app-data/client";

export function sourceFixture() {
  const key = generateSecretKey();
  const bot = nip19.npubEncode(getPublicKey(generateSecretKey()));
  const author = nip19.npubEncode(getPublicKey(key));
  const id = "10000000-0000-4000-8000-000000000001";
  const channelId = "10000000-0000-4000-8000-000000000002";
  const threadId = "10000000-0000-4000-8000-000000000003";
  const workspaceId = "10000000-0000-4000-8000-000000000004";
  const binding: AppRuntimeBinding = {
    profile: "fresh_app",
    connectionId: id,
    origin: "https://fresh.example",
    serviceNpub: bot,
    signerNpub: bot,
    workspaceId,
    appNpub: bot,
    manifestVersion: "1",
    manifestSha256: "a".repeat(64),
  };
  const body = `@[Bot](mention:agent:${bot}) Help`;
  const event = finalizeEvent(
    {
      kind: 33358,
      created_at: 1,
      content: body,
      tags: [
        ["protocol", "flightdeck_pg_message_instruction"],
        ["workspace_id", workspaceId],
        ["app_npub", bot],
        ["record_id", id],
        ["channel_id", channelId],
        ["thread_id", threadId],
        ["body_sha256", sha256(body)],
      ],
    },
    key,
  );
  const message: JsonRecord = {
    id,
    workspace_id: workspaceId,
    container_id: channelId,
    thread_id: threadId,
    body,
    row_version: "1",
    created_by_actor_id: id,
    updated_by_actor_id: id,
    metadata_json: JSON.stringify({
      mentions: [{ type: "agent", npub: bot, label: "Bot" }],
    }),
    instruction_event_json: JSON.stringify(event),
  };
  const mention: JsonRecord = {
    id: threadId,
    workspace_id: workspaceId,
    container_id: channelId,
    message_id: id,
    row_version: "1",
    created_by_actor_id: id,
    updated_by_actor_id: id,
    mentioned_actor_id: channelId,
    mentioned_npub: bot,
    mention_kind: "agent",
    label: "Bot",
    metadata_json: JSON.stringify({
      source_event_id: event.id,
      source_row_version: "1",
      source_author_npub: author,
      body_sha256: sha256(body),
    }),
  };
  const directory = [
    { actor_id: id, npub: author, kind: "human" },
    { actor_id: channelId, npub: bot, kind: "agent" },
  ];
  const thread = {
    id: threadId,
    workspace_id: workspaceId,
    container_id: channelId,
  };
  const channel = { id: channelId, workspace_id: workspaceId };
  const verify = (m = message, n = mention) =>
    verifyMessageSource(binding, m, n, directory, thread, channel);
  return { binding, message, mention, directory, thread, channel, verify };
}
