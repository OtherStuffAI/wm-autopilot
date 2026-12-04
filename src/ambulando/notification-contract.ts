import { AppDataError, type JsonRecord } from "../app-data/client";
import { nameUuid } from "./stable-id";

export const notificationRegistryV1 = Object.freeze({
  app_id: "ambulando",
  version: 1,
  categories: ["mention", "task_assignment", "comment_tag"].map((category) => ({
    category,
    mandatory: false,
    default_inbox: true,
    default_alert: false,
  })),
});
export function notificationId(
  kind: "head" | "item" | "change" | "receipt",
  workspace: string,
  ...parts: string[]
): string {
  return nameUuid(
    `ambulando:fresh-notification:${kind}:${workspace}:${parts.join(":")}`,
  );
}
export function notificationRule(
  rules: JsonRecord[],
  owner: string,
  category: string,
  channel: "inbox" | "alert",
): boolean {
  const declaration = notificationRegistryV1.categories.find(
    (item) => item.category === category,
  );
  if (!declaration) throw new AppDataError("notification_category_unsupported");
  const owned = rules.filter(
    (rule) => rule.deleted_at == null && rule.owner_actor_id === owner,
  );
  for (const rule of owned)
    if (
      rule.created_by_actor_id !== owner ||
      rule.updated_by_actor_id !== owner ||
      !["on", "off", "default"].includes(String(rule.mode))
    )
      throw new AppDataError("notification_rule_provenance_invalid");
  const active = owned.filter(
    (rule) =>
      rule.channel === channel &&
      rule.mode !== "default" &&
      ["*", "ambulando"].includes(String(rule.source_app_id)) &&
      ["*", category].includes(String(rule.category)) &&
      ["*", "ambulando"].includes(String(rule.client_app_id)),
  );
  const score = (rule: JsonRecord) =>
    (rule.source_app_id === "ambulando" ? 4 : 0) +
    (rule.category === category ? 2 : 0) +
    (rule.client_app_id === "ambulando" ? 1 : 0);
  active.sort((a, b) => score(b) - score(a));
  if (active.length > 1 && score(active[0]!) === score(active[1]!))
    throw new AppDataError("notification_rule_duplicate");
  return active.length
    ? active[0]!.mode === "on"
    : channel === "inbox"
      ? declaration.default_inbox
      : declaration.default_alert;
}

export interface NotificationSource {
  recipientActorId: string;
  producerActorId: string;
  category: "mention" | "task_assignment" | "comment_tag";
  table: string;
  id: string;
  eventId: string;
  version: string;
  actorId: string;
  occurredAt: string;
  target: JsonRecord;
}
