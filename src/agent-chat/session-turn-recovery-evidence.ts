import { messageStore } from "../storage/message-store";
import { sessionArchiveStore } from "../storage/session-archive-store";

export type SessionTurnRecoveryEvidence = "archived" | "stored" | "missing";

/** Metadata-only lookup; archival never establishes completion of accepted work. */
export function sessionTurnRecoveryEvidence(sessionId: string): SessionTurnRecoveryEvidence {
  if (messageStore.getSession(sessionId)) return "stored";
  return sessionArchiveStore.getArchivedSession(sessionId) ? "archived" : "missing";
}
