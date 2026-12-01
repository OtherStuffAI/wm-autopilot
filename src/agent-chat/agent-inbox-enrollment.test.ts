import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentInboxError, type AgentInboxEnvelope, type AgentInboxRequestContext } from "./agent-inbox-client";
import { enrollmentNotificationStatus } from "./agent-inbox-enrollment";
import { AgentInboxProcessor } from "./agent-inbox-runtime";
import { AgentInboxStore } from "./agent-inbox-store";
import type { WorkspaceSubscriptionRecord } from "./types";

const createdAt = "2026-12-01T01:41:41.000Z";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function notification(id: string, occurredAt?: string): AgentInboxEnvelope {
  return { id, seq: 1, state: "active", kind: "chat_mention", occurred_at: occurredAt,
    source: { type: "message", id, version: 1, channel_id: "channel", thread_id: "thread", task_id: null, doc_id: null } };
}

function harness(notifications: AgentInboxEnvelope[], safe = true, failFirstAck = false) {
  const dir = mkdtempSync(join(tmpdir(), "inbox-enrollment-"));
  dirs.push(dir);
  const store = new AgentInboxStore(join(dir, "db.sqlite"));
  store.setMode("sub", "inbox_required", "consumer");
  if (safe) store.requireNotificationOnly("sub");
  const dispatched: string[] = [];
  const contexts: string[] = [];
  const acks: Array<{ id: string; outcome: string; code?: string | null }> = [];
  let ackFailed = false;
  const record = { subscriptionId: "sub", createdAt } as WorkspaceSubscriptionRecord;
  const request = { botIdentity: { botNpub: "npub1bot" } } as AgentInboxRequestContext;
  const processor = new AgentInboxProcessor({
    store, dispatch: async (_record, event) => { dispatched.push(event.entity_id!); }, record: () => {},
    client: {
      createSubscription: async () => ({ created: true, recipient_npub: "npub1bot", cursor: "tower~0",
        subscription: { id: "tower", consumer_id: "consumer", floor_at: safe ? createdAt : "2026-11-30T01:41:41.000Z", policy_version: 1, acked_through_seq: 0 } }),
      list: async () => ({ subscription_id: "tower", notifications, next_cursor: "tower~1", has_more: false }),
      context: async (_request, id) => {
        contexts.push(id);
        return { notification: notifications.find((n) => n.id === id), source: { id, channel_id: "channel", thread_id: "thread", body: "fresh mention" },
          channel: { id: "channel", workspace_id: "workspace" }, thread: { id: "thread" }, window: { messages: [] } } as any;
      },
      ack: async (_request, id, input) => {
        if (failFirstAck && !ackFailed) { ackFailed = true; throw new AgentInboxError(503, "unavailable", "transient", "retry"); }
        acks.push({ id, outcome: input.outcome, code: input.code });
        return { outcome: input.outcome, replayed: false, acked_through_seq: 1 };
      },
    },
  });
  return { store, dispatched, contexts, acks, poll: (overrides = {}) => processor.pollOnce({ ...record, ...overrides }, request) };
}

describe("fresh inbox enrollment", () => {
  test("copied lookback is acknowledged without context reads; a new mention dispatches", async () => {
    const h = harness([notification("copied", "2026-11-30T20:00:00.000Z"), notification("fresh", createdAt)]);
    expect(await h.poll()).toEqual({ status: "idle" });
    expect(h.contexts).toEqual(["fresh"]);
    expect(h.dispatched).toEqual(["fresh"]);
    expect(h.acks).toEqual([{ id: "copied", outcome: "suppressed", code: "before_enrollment" }, { id: "fresh", outcome: "handled", code: null }]);
    expect(h.store.get("sub")?.cursor).toBe("tower~1");
  });

  test("suppression survives failed acknowledgement and processor recovery", async () => {
    const h = harness([notification("copied", "2026-11-30T20:00:00.000Z")], true, true);
    expect((await h.poll()).status).toBe("backoff");
    expect(h.store.get("sub")?.cursor).toBe("tower~0");
    expect((await h.poll()).status).toBe("idle");
    expect(h.contexts).toEqual([]);
    expect(h.dispatched).toEqual([]);
    expect(h.store.ledger("sub", "copied")).toMatchObject({ outcome: "suppressed", code: "before_enrollment", attempts: 0 });
    expect(h.acks).toHaveLength(1);
  });

  test("existing migrated inbox retains its lookback recovery", async () => {
    const h = harness([notification("existing", "2026-11-30T20:00:00.000Z")], false);
    expect((await h.poll()).status).toBe("idle");
    expect(h.dispatched).toEqual(["existing"]);
  });

  test("missing source or Tower floor timestamps halt without dispatch or cursor advance", async () => {
    for (const [occurredAt, floorTime] of [[undefined, createdAt], [createdAt, "invalid"]]) {
      const h = harness([notification("invalid", occurredAt)]);
      h.store.update("sub", { floorAt: floorTime, cursor: "tower~0", towerSubscriptionId: "tower" });
      expect(await h.poll()).toMatchObject({ status: "halt", code: "agent_inbox_enrollment_timestamp_invalid" });
      expect(h.contexts).toEqual([]);
      expect(h.dispatched).toEqual([]);
      expect(h.acks).toEqual([]);
      expect(h.store.get("sub")?.cursor).toBe("tower~0");
    }
  });

  test("host clock ahead of Tower does not suppress a fresh mention", async () => {
    const h = harness([notification("fresh", createdAt)]);
    expect((await h.poll({ createdAt: "2026-12-01T01:42:41.000Z" })).status).toBe("idle");
    expect(h.dispatched).toEqual(["fresh"]);
  });

  test("timestamp offsets compare as instants and equality remains eligible", () => {
    expect(enrollmentNotificationStatus(createdAt, notification("equal", "2026-12-01T09:41:41.000+08:00"))).toBe("fresh");
    expect(enrollmentNotificationStatus(createdAt, notification("old", "2026-12-01T09:41:40.999+08:00"))).toBe("historical");
  });
});
