import type { AgentInboxEnvelope } from "./agent-inbox-client";

/** Tower's inbox includes a 24-hour lookback; new Autopilot bindings accept only fresh instructions. */
export function enrollmentNotificationStatus(createdAt: string, notification: AgentInboxEnvelope): "fresh" | "historical" | "invalid" {
  const enrollmentTime = Date.parse(createdAt);
  const sourceTime = Date.parse(notification.occurred_at ?? "");
  if (!Number.isFinite(enrollmentTime) || !Number.isFinite(sourceTime)) return "invalid";
  return sourceTime < enrollmentTime ? "historical" : "fresh";
}
