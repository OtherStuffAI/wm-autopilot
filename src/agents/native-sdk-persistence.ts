import type { AdapterSessionContext } from "./agent-adapter";
import { messageStore } from "../storage/message-store";
import type { SessionSnapshot } from "./process-manager";

/** SDK events are durable before live-card retention can evict them. */
export function buildNativeSdkPersistence(session: Pick<SessionSnapshot, "id" | "metadata">): Partial<AdapterSessionContext> {
  if (!["codex-sdk", "claude-sdk"].includes(session.metadata?.agentTransport ?? "")) return {};
  const sourceId = session.metadata?.resumedFromWingmanSessionId;
  if (sourceId) messageStore.copySessionMessages(sourceId, session.id);
  return { nativeSdkPersistence: {
    createdAt: (id) => messageStore.messageCreatedAt(session.id, id),
    save: (message) => messageStore.upsertMessages(session.id, [message]),
    currentTurn: (turnId) => messageStore.listCurrentTurnMessages(session.id, turnId),
  } };
}
