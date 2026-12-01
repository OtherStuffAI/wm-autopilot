import type { AgentInboxEnvelope } from "./agent-inbox-client";

/** Compare only Tower-issued timestamps; the Autopilot host clock cannot suppress fresh work. */
export function enrollmentNotificationStatus(floorAt: string, notification: AgentInboxEnvelope): "fresh" | "historical" | "invalid" {
  const enrollmentTime = Date.parse(floorAt);
  const sourceTime = Date.parse(notification.occurred_at ?? "");
  if (!Number.isFinite(enrollmentTime) || !Number.isFinite(sourceTime)) return "invalid";
  return sourceTime < enrollmentTime ? "historical" : "fresh";
}
