import { test, expect } from "bun:test";
import { notificationRule } from "./notification-contract";

test("recipient wildcard rule specificity matches the native inbox projection", () => {
  const owner = "owner",
    base = {
      owner_actor_id: owner,
      created_by_actor_id: owner,
      updated_by_actor_id: owner,
      source_app_id: "*",
      category: "*",
      client_app_id: "*",
      channel: "inbox",
      mode: "off",
    };
  expect(notificationRule([base], owner, "mention", "inbox")).toBe(false);
  expect(
    notificationRule(
      [
        base,
        {
          ...base,
          source_app_id: "ambulando",
          category: "mention",
          mode: "on",
        },
      ],
      owner,
      "mention",
      "inbox",
    ),
  ).toBe(true);
  expect(
    notificationRule(
      [
        base,
        {
          ...base,
          source_app_id: "ambulando",
          category: "mention",
          mode: "default",
        },
      ],
      owner,
      "mention",
      "inbox",
    ),
  ).toBe(false);
  expect(() =>
    notificationRule(
      [{ ...base, updated_by_actor_id: "producer" }],
      owner,
      "mention",
      "inbox",
    ),
  ).toThrow("notification_rule_provenance_invalid");
});
