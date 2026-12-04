import { nip19, verifyEvent, type Event } from "nostr-tools";
import {
  AppDataError,
  decimal,
  object,
  uuid,
  type AppRuntimeBinding,
  type JsonRecord,
} from "../app-data/client";
import type { CommentTable } from "./comment-tools";
import { sha256 } from "./message-source";

/** Detached native comment proof authenticates the actual current mutator, never borrows historical creator authority. */
export function verifyCommentSource(
  binding: AppRuntimeBinding,
  table: CommentTable,
  row: JsonRecord,
  parent: JsonRecord,
  directory: JsonRecord[],
): {
  eventId: string;
  mentions: JsonRecord[];
  actorId: string;
  version: string;
} {
  const fail = (): never => {
    throw new AppDataError("comment_source_invalid");
  };
  const parentColumn =
    table === "task_comments"
      ? "task_id"
      : table === "doc_comments"
        ? "doc_id"
        : "file_id";
  if (
    row.workspace_id !== binding.workspaceId ||
    parent.workspace_id !== binding.workspaceId ||
    row.deleted_at != null ||
    parent.deleted_at != null ||
    row[parentColumn] !== parent.id ||
    row.container_id !== parent.container_id ||
    typeof row.body !== "string" ||
    !row.updated_by_actor_id
  )
    fail();
  let metadata: JsonRecord;
  try {
    metadata = object(JSON.parse(String(row.metadata_json)));
  } catch {
    fail();
  }
  if (Buffer.byteLength(String(row.metadata_json)) > 32768) fail();
  const wrapper = object(metadata!.authored_comment_v1);
  if (
    wrapper.version !== 1 ||
    Object.keys(wrapper).sort().join(",") !== "event,version"
  )
    fail();
  const detached = object(wrapper.event);
  if (
    "content" in detached ||
    Object.keys(detached).sort().join(",") !==
      "created_at,id,kind,pubkey,sig,tags"
  )
    fail();
  const event = { ...detached, content: row.body } as unknown as Event;
  if (!verifyEvent(event) || event.kind !== 33358 || event.tags.length !== 10)
    fail();
  const actor = directory.find(
    (member) =>
      member.actor_id === row.updated_by_actor_id &&
      member.npub === nip19.npubEncode(event.pubkey),
  );
  if (!actor) fail();
  const version = decimal(row.row_version);
  const expected = {
    protocol: "flightdeck_pg_message_instruction",
    purpose: "ambulando_comment_v1",
    body_sha256: sha256(String(row.body)),
    workspace_id: binding.workspaceId,
    app_npub: binding.appNpub,
    record_id: uuid(row.id),
    channel_id: uuid(row.container_id),
    source_table: table,
    parent_id: uuid(parent.id),
    source_row_version: version,
  };
  for (const [key, value] of Object.entries(expected)) {
    const tags = event.tags.filter((tag) => tag[0] === key);
    if (tags.length !== 1 || tags[0]!.length !== 2 || tags[0]![1] !== value)
      fail();
  }
  if (!Array.isArray(metadata!.mentions) || metadata!.mentions.length > 32)
    fail();
  const mentions = (metadata!.mentions as unknown[]).map(object);
  const seen = new Set<string>();
  const tokens = new Set(
    [
      ...String(row.body).matchAll(
        /@\[([^\]\r\n]+)\]\(mention:(person|agent):([^()\s]+)\)/g,
      ),
    ].map((match) => JSON.stringify([match[2], match[3], match[1]])),
  );
  for (const mention of mentions) {
    const key = JSON.stringify([mention.type, mention.npub, mention.label]);
    if (
      !tokens.has(key) ||
      seen.has(key) ||
      !directory.some(
        (member) =>
          member.npub === mention.npub &&
          (member.kind === "agent") === (mention.type === "agent"),
      )
    )
      fail();
    seen.add(key);
  }
  if (tokens.size !== seen.size) fail();
  return {
    eventId: event.id,
    mentions,
    actorId: String(actor!.actor_id),
    version,
  };
}
