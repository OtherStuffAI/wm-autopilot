import { createHash } from "node:crypto";
import { nip19, verifyEvent, type Event } from "nostr-tools";
import {
  AppDataError,
  decimal,
  object,
  uuid,
  type AppRuntimeBinding,
  type JsonRecord,
} from "../app-data/client";

export interface VerifiedMessageSource {
  eventId: string;
  messageId: string;
  channelId: string;
  threadId: string;
  rowVersion: string;
  authorNpub: string;
  recipientNpub: string;
  body: string;
  bodySha256: string;
  /** Set when an owner's live Inbox assignment, not a mention, admits this signed capture. */
  intake?: "inbox_assignment";
}
export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function json(value: unknown): JsonRecord {
  if (typeof value !== "string")
    throw new AppDataError("message_source_invalid");
  try {
    return object(JSON.parse(value));
  } catch {
    throw new AppDataError("message_source_invalid");
  }
}
function refuse(): never {
  throw new AppDataError("message_source_invalid");
}

/** Rows must be freshly fetched with the recipient's CURRENT ACL; journal content is never dispatch authority. */
export function verifyMessageSource(
  binding: AppRuntimeBinding,
  message: JsonRecord,
  mention: JsonRecord,
  directory: JsonRecord[],
  thread: JsonRecord,
  channel: JsonRecord,
  recipientIdentity = { npub: binding.signerNpub, kind: "agent" },
): VerifiedMessageSource {
  if (
    message.workspace_id !== binding.workspaceId ||
    mention.workspace_id !== binding.workspaceId ||
    thread.workspace_id !== binding.workspaceId ||
    channel.workspace_id !== binding.workspaceId ||
    message.deleted_at != null ||
    mention.deleted_at != null ||
    thread.deleted_at != null ||
    channel.deleted_at != null ||
    mention.message_id !== message.id ||
    mention.container_id !== message.container_id ||
    thread.id !== message.thread_id ||
    thread.container_id !== message.container_id ||
    channel.id !== message.container_id ||
    !message.created_by_actor_id ||
    message.updated_by_actor_id !== message.created_by_actor_id ||
    mention.created_by_actor_id !== message.created_by_actor_id ||
    mention.updated_by_actor_id !== message.created_by_actor_id
  )
    refuse();
  const author = directory.filter(
    (actor) => actor.actor_id === message.created_by_actor_id,
  );
  const recipient = directory.filter(
    (actor) =>
      actor.npub === recipientIdentity.npub &&
      actor.kind === recipientIdentity.kind,
  );
  if (
    author.length !== 1 ||
    recipient.length !== 1 ||
    mention.mentioned_actor_id !== recipient[0]!.actor_id ||
    mention.mentioned_npub !== recipientIdentity.npub ||
    mention.mention_kind !==
      (recipientIdentity.kind === "agent" ? "agent" : "person")
  )
    refuse();
  const event = signedInstruction(binding, message, String(author[0]!.npub));
  const source = json(mention.metadata_json);
  const version = decimal(message.row_version);
  const authorNpub = nip19.npubEncode(event.pubkey);
  if (
    source.source_author_npub !== authorNpub ||
    source.source_event_id !== event.id ||
    source.source_row_version !== version ||
    source.body_sha256 !== sha256(event.content)
  )
    refuse();
  const label = mention.label;
  if (
    typeof label !== "string" ||
    !label ||
    label.length > 256 ||
    /[\]\r\n]/.test(label) ||
    !event.content.includes(
      `@[${label}](mention:${mention.mention_kind}:${recipientIdentity.npub})`,
    )
  )
    refuse();
  const metadata = json(message.metadata_json);
  if (!Array.isArray(metadata.mentions)) refuse();
  const structured = metadata.mentions
    .map(object)
    .filter(
      (item) =>
        item.type === mention.mention_kind &&
        item.npub === recipientIdentity.npub,
    );
  if (structured.length !== 1 || structured[0]!.label !== label) refuse();
  return {
    eventId: event.id,
    messageId: uuid(message.id),
    channelId: uuid(message.container_id),
    threadId: uuid(message.thread_id),
    rowVersion: version,
    authorNpub,
    recipientNpub: recipientIdentity.npub,
    body: event.content,
    bodySha256: sha256(event.content),
  };
}

/** The author's original kind 33358 instruction for exactly this message row and revision. */
function signedInstruction(
  binding: AppRuntimeBinding,
  message: JsonRecord,
  authorNpub: string,
): Event {
  let event: Event;
  try {
    event = json(message.instruction_event_json) as unknown as Event;
    if (!verifyEvent(event)) refuse();
  } catch {
    refuse();
  }
  const version = decimal(message.row_version);
  if (
    event.kind !== 33358 ||
    typeof message.body !== "string" ||
    event.content !== message.body ||
    authorNpub !== nip19.npubEncode(event.pubkey)
  )
    refuse();
  const expected: Record<string, unknown> = {
    protocol: "flightdeck_pg_message_instruction",
    workspace_id: binding.workspaceId,
    app_npub: binding.appNpub,
    record_id: message.id,
    channel_id: message.container_id,
    thread_id: message.thread_id,
    body_sha256: sha256(event.content),
  };
  for (const [key, value] of Object.entries(expected)) {
    const tags = event.tags.filter((tag) => tag[0] === key);
    if (
      typeof value !== "string" ||
      tags.length !== 1 ||
      tags[0]!.length !== 2 ||
      tags[0]![1] !== value
    )
      refuse();
  }
  const revisions = event.tags.filter((tag) => tag[0] === "revision");
  if (
    version === "1"
      ? revisions.length !== 0
      : revisions.length !== 1 ||
        revisions[0]!.length !== 2 ||
        revisions[0]![1] !== version
  )
    refuse();
  return event;
}

/**
 * A root message signed by its server-stamped author, admitted for the bound agent without a mention.
 * Callers must separately prove why this author may instruct the recipient (an Inbox owner's live assignment).
 */
export function verifyOwnerSignedSource(
  binding: AppRuntimeBinding,
  message: JsonRecord,
  thread: JsonRecord,
  channel: JsonRecord,
  directory: JsonRecord[],
): VerifiedMessageSource {
  if (
    message.workspace_id !== binding.workspaceId ||
    thread.workspace_id !== binding.workspaceId ||
    channel.workspace_id !== binding.workspaceId ||
    message.deleted_at != null ||
    thread.deleted_at != null ||
    channel.deleted_at != null ||
    thread.id !== message.thread_id ||
    thread.container_id !== message.container_id ||
    thread.source_message_id !== message.id ||
    thread.parent_thread_id != null ||
    channel.id !== message.container_id ||
    !message.created_by_actor_id ||
    message.updated_by_actor_id !== message.created_by_actor_id
  )
    refuse();
  const author = directory.filter(
    (actor) => actor.actor_id === message.created_by_actor_id,
  );
  const recipient = directory.filter(
    (actor) => actor.npub === binding.signerNpub && actor.kind === "agent",
  );
  if (author.length !== 1 || recipient.length !== 1) refuse();
  const event = signedInstruction(binding, message, String(author[0]!.npub));
  return {
    eventId: event.id,
    messageId: uuid(message.id),
    channelId: uuid(message.container_id),
    threadId: uuid(message.thread_id),
    rowVersion: decimal(message.row_version),
    authorNpub: String(author[0]!.npub),
    recipientNpub: binding.signerNpub,
    body: event.content,
    bodySha256: sha256(event.content),
    intake: "inbox_assignment",
  };
}
