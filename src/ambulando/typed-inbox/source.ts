import { createHash } from "node:crypto";
import { AppDataError } from "../../app-data/client";
import {
  verifyFlightDeckPgInstructionSignature,
  isNostrEventLike,
} from "../../agent-chat/instruction-signature";
import type { FlightDeckPgMessage } from "../../agent-chat/tower-client";
import type { VerifiedMessageSource } from "../message-source";

const SIGNATURE_METADATA_KEY = "agent_instruction_signature";

function refuse(): never {
  throw new AppDataError("message_source_invalid");
}

/**
 * Builds the verified source for an owner's root capture message in a typed channel. The author's original kind
 * 33358 instruction signature is verified for this exact body, workspace, channel and thread, and the signer must be
 * the server-stamped author. Mentions of the agent are required unless the caller proves assignment separately.
 */
export function typedMessageSource(input: {
  message: FlightDeckPgMessage;
  workspaceId: string;
  channelId: string;
  agentNpub: string;
  requireMention: boolean;
}): VerifiedMessageSource {
  const { message } = input;
  const body = message.body;
  const authorNpub = message.created_by_actor_npub ?? message.sender_npub ?? null;
  if (
    typeof body !== "string" ||
    !body ||
    !authorNpub ||
    (message.workspace_id && message.workspace_id !== input.workspaceId) ||
    message.channel_id !== input.channelId ||
    message.id === undefined ||
    // A root capture starts its own thread; replies and branches are never captures.
    (message.thread_source_message_id ?? message.id) !== message.id
  )
    return refuse();
  const threadId = message.thread_id ?? message.thread_source_message_id ?? message.id;
  const metadata =
    message.metadata && typeof message.metadata === "object" && !Array.isArray(message.metadata)
      ? message.metadata
      : {};
  const signature = metadata[SIGNATURE_METADATA_KEY];
  const check = verifyFlightDeckPgInstructionSignature({
    signature,
    body,
    actorNpub: authorNpub,
    workspaceId: input.workspaceId,
    channelId: input.channelId,
    threadId,
  });
  const wrapper = signature as { nostr_event?: unknown } | null;
  if (!check.ok || !wrapper || !isNostrEventLike(wrapper.nostr_event)) return refuse();
  if (input.requireMention) {
    const mentions = Array.isArray(message.mentions)
      ? message.mentions
      : Array.isArray(metadata.mentions)
        ? (metadata.mentions as unknown[])
        : [];
    const structured = mentions.some(
      (entry) =>
        !!entry &&
        typeof entry === "object" &&
        (entry as Record<string, unknown>).type === "agent" &&
        (entry as Record<string, unknown>).npub === input.agentNpub,
    );
    if (!structured || !body.includes(`(mention:agent:${input.agentNpub})`))
      return refuse();
  }
  return {
    eventId: wrapper.nostr_event.id,
    messageId: message.id,
    channelId: input.channelId,
    threadId,
    rowVersion: String(message.row_version ?? 1),
    authorNpub,
    recipientNpub: input.agentNpub,
    body,
    bodySha256: createHash("sha256").update(body, "utf8").digest("hex"),
    ...(input.requireMention ? {} : { intake: "inbox_assignment" as const }),
  };
}
