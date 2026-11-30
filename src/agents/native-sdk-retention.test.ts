import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageStore } from "../storage/message-store";
import { NativeSdkActivity, findNativeTurnFinal } from "./native-sdk-contract";
import { recordCodexSdkActivity } from "./codex-sdk-activity";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sdk-retention-")); roots.push(root);
  const store = new MessageStore(join(root, "history.db"));
  store.recordSession({ id: "sdk", agent: "codex", startedAt: new Date().toISOString() });
  const activity = new NativeSdkActivity(() => {}, {
    save: (message) => store.upsertMessages("sdk", [message]),
    createdAt: (id) => store.messageCreatedAt("sdk", id),
    currentTurn: (turnId) => store.listCurrentTurnMessages("sdk", turnId),
  });
  return { activity, store };
}

test("SDK multi-turn output is durable before eviction, stable after oversize updates, and final remains readable", () => {
  const { activity, store } = fixture();
  for (let turn = 0; turn < 64; turn++) {
    activity.beginTurn(`turn-${turn}`);
    activity.upsert(`turn-${turn}:user`, "user", "same prompt");
    for (let item = 0; item < 3; item++) {
      const event = { type: "item.completed", item: { type: "command_execution", id: `tool-${item}`,
        command: "fixture", status: "completed", aggregated_output: `${turn}:${item}:` + "x".repeat(200_000) } };
      recordCodexSdkActivity(event as never, activity, `turn-${turn}`);
      recordCodexSdkActivity(event as never, activity, `turn-${turn}`);
    }
    activity.upsert(`turn-${turn}:final`, "assistant", `final ${turn}`);
    expect(activity.metrics().estimatedBytes).toBeLessThanOrEqual(activity.metrics().maxBytes);
    expect(findNativeTurnFinal(activity.currentTurn())?.content).toBe(`final ${turn}`);
  }
  expect(store.listSessionMessages("sdk")).toHaveLength(64 * 5);
  expect(store.listSessionMessages("sdk")[1]?.content).toContain("0:0:");
  activity.beginTurn("oversize");
  activity.upsert("oversize-user", "user", "oversize prompt");
  const first = activity.upsert("huge", "agent-tools", "x".repeat(600_000));
  const updated = activity.upsert("huge", "agent-tools", "y".repeat(600_000));
  expect(updated.createdAt).toBe(first.createdAt);
  expect(activity.metrics().oversized).toBeGreaterThan(0);
  expect(store.listCurrentTurnMessages("sdk")).toHaveLength(2);
  expect(store.listCurrentTurnMessages("sdk")[1]?.content.length).toBe(600_000);
  activity.clear();
  expect(activity.metrics().entries).toBe(0);
  expect(store.listSessionMessages("sdk")).toHaveLength(322);
});

test("failed durable save propagates before emitting or evicting", () => {
  const emitted: unknown[] = [];
  let fail = false;
  const activity = new NativeSdkActivity((message) => emitted.push(message), {
    save: () => { if (fail) throw new Error("disk failure"); }, currentTurn: () => [],
  });
  activity.beginTurn("turn");
  activity.upsert("old", "agent-tools", "preserve");
  const before = activity.metrics();
  fail = true;
  expect(() => activity.upsert("new", "agent-tools", "x".repeat(600_000))).toThrow("disk failure");
  expect(emitted).toHaveLength(1);
  expect(activity.metrics()).toEqual(before);
});

test("legacy SDK final and resumed full timeline survive without hydrating or reimporting history", () => {
  const { store } = fixture();
  const old = [
    { role: "user", content: "first prompt", createdAt: "2026-11-29T00:00:00Z" },
    { role: "assistant", content: "first final", createdAt: "2026-11-29T00:00:01Z" },
    { role: "user", content: "accepted prompt", createdAt: "2026-11-30T00:00:00Z" },
    { role: "agent-tools", content: "full historical tool output", createdAt: "2026-11-30T00:00:01Z" },
    { role: "assistant", content: "accepted final", createdAt: "2026-11-30T00:00:02Z" },
  ];
  store.replaceMessages("sdk", old);
  expect(store.listCurrentTurnMessages("sdk").map(message => message.content)).toEqual(old.slice(2).map(message => message.content));
  store.recordSession({ id: "resumed", agent: "claude", startedAt: new Date().toISOString() });
  store.copySessionMessages("sdk", "resumed");
  store.copySessionMessages("sdk", "resumed");
  expect(store.listSessionMessages("resumed").map(message => message.content)).toEqual(old.map(message => message.content));
  expect(findNativeTurnFinal(store.listCurrentTurnMessages("resumed"))?.content).toBe("accepted final");
  store.upsertMessages("resumed", [{ role: "user", content: "new prompt", createdAt: "2026-11-30T01:00:00Z", messageId: "new-user", turnId: "new-turn" }]);
  expect(store.listCurrentTurnMessages("resumed")).toHaveLength(1);
  expect(store.listSessionMessages("resumed")).toHaveLength(6);
  expect(store.listSessionMessages("sdk")).toHaveLength(5);
});


test("late resumed history copy cannot replace a newer target current turn", () => {
  const { store } = fixture();
  store.replaceMessages("sdk", [
    { role: "user", content: "old", createdAt: "2026-11-29T00:00:00Z" },
    { role: "assistant", content: "old answer", createdAt: "2026-11-29T00:00:01Z" },
  ]);
  store.recordSession({ id: "target", agent: "claude", startedAt: new Date().toISOString() });
  store.upsertMessages("target", [
    { role: "user", content: "newer", createdAt: "2026-11-30T00:00:00Z", messageId: "new", turnId: "new-turn" },
    { role: "assistant", content: "newer answer", createdAt: "2026-11-30T00:00:01Z", messageId: "final", turnId: "new-turn" },
  ]);
  store.copySessionMessages("sdk", "target"); store.copySessionMessages("sdk", "target");
  expect(store.listSessionMessages("target")).toHaveLength(4);
  expect(store.listCurrentTurnMessages("target").map(message => message.content)).toEqual(["newer", "newer answer"]);
  expect(store.listSessionMessages("sdk")).toHaveLength(2);
});


test("explicit live turn reads preserve tool-only activity without importing unrelated history", () => {
  const { activity, store } = fixture();
  activity.beginTurn("tool-only"); activity.upsert("tool", "agent-tools", "tool-only result");
  expect(activity.currentTurn().map(message => message.content)).toEqual(["tool-only result"]);
  expect(store.listCurrentTurnMessages("sdk")).toEqual([]);
  expect(store.listSessionMessages("sdk")).toHaveLength(1);
});
