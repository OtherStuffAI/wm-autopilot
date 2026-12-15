import { rebindNativeDirectChatRecovery } from "../agent-chat/direct-chat-native-recovery";
import { DirectChatTurnStore } from "../agent-chat/direct-chat-turn-store";
import { ChatInterceptStateStore } from "../agent-chat/chat-intercept-state-store";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptQueueStore } from "../storage/prompt-queue-store";
import { SessionDispatchInboxCoordinator } from "./session-dispatch-inbox";
import { SessionDispatchService } from "./session-dispatch-service";
import { SessionDispatchStore } from "./session-dispatch-store";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function session(id: string, owner = "npub1owner", runtimeStatus: "running" | "stable" = "running") {
  return { id, npub: owner, metadata: { AGENT: true, billingMode: "subscription", ownerNpub: owner },
    status: "running", agent: "claude-code", port: 3700, agentRuntimeStatus: runtimeStatus } as any;
}

function fixture(options: { supervisorRuntime?: "running" | "stable"; validateContext?: (session: any) => boolean;
  snapshotOrigin?: (parent: any, workerSessionId: string) => void } = {}) {
  const root = mkdtempSync(join(tmpdir(), "dispatch-service-")); roots.push(root);
  const store = new SessionDispatchStore(join(root, "dispatch.db"));
  const queue = new PromptQueueStore(join(root, "queue.db"));
  const inbox = new SessionDispatchInboxCoordinator(store);
  const sessions = new Map([["supervisor", session("supervisor", "npub1owner", options.supervisorRuntime)]]);
  let workerNumber = 0;
  const adapters = new Map<string, any>();
  const createSession = mock(async () => {
    const index = ++workerNumber;
    const worker = session(`worker-${index}`);
    sessions.set(worker.id, worker);
    adapters.set(worker.id, { deliversPromptsDirectly: () => true, fetchStatus: async () => "stable",
      fetchMessages: async () => [{ role: "user", content: `Work ${index}`, createdAt: "2026-01-01T00:00:00Z" },
        { role: "assistant", content: `Done ${index}`, createdAt: `2026-01-01T00:01:${String(index).padStart(2, "0")}Z` }] });
    return worker;
  });
  const manager = {
    getSession: (id: string) => sessions.get(id),
    getAdapter: (id: string) => adapters.get(id) ?? null,
    createSession,
  } as any;
  const requested = mock(async () => {});
  const closedWorkers: string[] = [];
  const service = new SessionDispatchService(store, manager, queue, () => {}, {},
    (id) => { closedWorkers.push(id); }, inbox, requested, options.validateContext, options.snapshotOrigin);
  return { root, store, queue, inbox, sessions, adapters, service, requested, closedWorkers, createSession };
}

describe("SessionDispatchService callback inbox", () => {
  test("polls only running dispatches so SQLite never sorts the full history", async () => {
    const f = fixture();
    const list = spyOn(f.store, "list");
    await f.service.checkRunning();
    expect(list.mock.calls).toEqual([[{ state: "running" }]]);
  });

  test("validates inherited context before worker creation and preserves exact callback", async () => {
    const f = fixture({ validateContext: (parent) => parent.metadata.flightdeckSubscriptionId === "trusted" });
    Object.assign(f.sessions.get("supervisor").metadata, {
      flightdeckTowerServiceNpub: "tower", flightdeckWorkspaceId: "workspace",
      flightdeckSubscriptionId: "trusted", agentChatBotNpub: "bot", agentChatAgentId: "profile",
    });
    const record = await f.service.create({ agent: "codex", prompt: "Work", callbackEnabled: true,
      callbackSessionId: "supervisor", callerSessionId: "supervisor",
      reportingContext: { taskId: "task", ownerNpub: "forged", agentChatBotNpub: "forged" } });
    expect(f.createSession.mock.calls[0]?.[6]).toMatchObject({ role: "dispatched-worker",
      callbackSessionId: "supervisor", agentChatBotNpub: "bot", agentChatAgentId: "profile",
      flightdeckWorkspaceId: "workspace", bindingType: "task", bindingId: "task" });
    expect(record.callbackSessionId).toBe("supervisor");
    f.sessions.set("intruder", session("intruder", "other"));
    await expect(f.service.create({ agent: "codex", prompt: "Work", callbackEnabled: true,
      callbackSessionId: "supervisor", callerSessionId: "intruder" })).rejects.toThrow("same owner");
    f.sessions.get("supervisor").metadata.flightdeckSubscriptionId = "forged";
    await expect(f.service.create({ agent: "codex", prompt: "Work", callbackEnabled: true,
      callbackSessionId: "supervisor" })).rejects.toThrow("active owner subscription");
    expect(f.createSession).toHaveBeenCalledTimes(1);
  });

  test("unmonitored dispatch ignores forged Flight Deck authority without requiring a resolver", async () => {
    const f = fixture();
    const record = await f.service.create({ agent: "codex", prompt: "Work", callbackEnabled: false,
      callbackSessionId: null, reportingContext: { flightdeckWorkspaceId: "forged", agentChatBotNpub: "evil" } });
    expect(record.callbackSessionId).toBeNull();
    expect(f.createSession.mock.calls[0]?.[6]).toEqual({ role: "dispatched-worker", callbackSessionId: undefined });
  });

  test("creates an owned dispatched-worker session through the manager issuance path", async () => {
    const f = fixture();

    await f.service.create({ agent: "codex", prompt: "Use broker capability", callbackEnabled: true,
      callbackSessionId: "supervisor" });

    expect(f.createSession).toHaveBeenCalledWith(
      "codex",
      undefined,
      undefined,
      { type: "session-dispatch", id: "supervisor" },
      undefined,
      "npub1owner",
      { role: "dispatched-worker", callbackSessionId: "supervisor" },
    );
  });

  test("captures a terminal result without adding a supervisor queue prompt", async () => {
    const f = fixture();
    const created = await f.service.create({ agent: "claude", prompt: "Work 1", callbackEnabled: true,
      callbackSessionId: "supervisor" });
    await f.service.checkRunning();

    expect(f.queue.getSessionQueue("supervisor")).toHaveLength(0);
    expect(f.service.getInbox("supervisor").callbacks).toHaveLength(1);
    expect(f.service.get(created.dispatchId, "supervisor")).toMatchObject({ state: "callback_pending",
      terminalStatus: "completed", terminalMessage: "Done 1", callbackPrompt: null });
    expect(f.requested).toHaveBeenCalledTimes(1);
    expect(f.closedWorkers).toEqual(["worker-1"]);
  });

  test("ten terminal results remain ten inbox items and consume no supervisor queue rows", async () => {
    const f = fixture();
    for (let index = 1; index <= 10; index += 1) {
      await f.service.create({ agent: "claude", prompt: `Work ${index}`, callbackEnabled: true,
        callbackSessionId: "supervisor" });
    }
    await f.service.checkRunning();
    expect(f.service.getInbox("supervisor").callbacks).toHaveLength(10);
    expect(f.queue.getSessionQueue("supervisor")).toHaveLength(0);
  });

  test("allows acknowledgement before a wake and prevents same-owner cross-session handling", async () => {
    const f = fixture();
    f.sessions.set("peer", session("peer"));
    const created = await f.service.create({ agent: "claude", prompt: "Work 1", callbackEnabled: true,
      callbackSessionId: "supervisor" });
    await f.service.checkRunning();

    expect(f.service.getInbox("peer").callbacks).toHaveLength(0);
    expect(() => f.service.acknowledge(created.dispatchId, "peer")).toThrow("Only the callback session");
    expect(f.service.acknowledge(created.dispatchId, "supervisor").state).toBe("acknowledged");
    expect(f.service.getInbox("supervisor").callbacks).toHaveLength(0);
    expect(f.service.close(created.dispatchId, "supervisor").state).toBe("closed");
  });

  test("rejects dispatch access from a session owned by someone else", async () => {
    const f = fixture();
    f.sessions.set("intruder", session("intruder", "npub1other"));
    const created = await f.service.create({ agent: "claude", prompt: "Work 1", callbackEnabled: true,
      callbackSessionId: "supervisor" });

    expect(() => f.service.get(created.dispatchId, "intruder")).toThrow("another owner");
    expect(() => f.service.acknowledge(created.dispatchId, "intruder")).toThrow("another owner");
  });

  test("keeps a stopped or missing supervisor inbox durable", async () => {
    const f = fixture();
    const created = await f.service.create({ agent: "claude", prompt: "Work 1", callbackEnabled: true,
      callbackSessionId: "supervisor" });
    f.sessions.delete("supervisor");
    await f.service.checkRunning();
    expect(f.store.listUnresolvedCallbacks("supervisor")).toHaveLength(1);
    expect(f.store.get(created.dispatchId)?.state).toBe("callback_pending");
    expect(f.queue.getSessionQueue("supervisor")).toHaveLength(0);
  });

  test("retries delayed Codex native discovery and captures timeout failure in the inbox", async () => {
    const root = mkdtempSync(join(tmpdir(), "dispatch-native-")); roots.push(root);
    const queue = new PromptQueueStore(join(root, "queue.db"));
    const store = new SessionDispatchStore(join(root, "dispatch.db"));
    const inbox = new SessionDispatchInboxCoordinator(store);
    let now = new Date("2026-01-01T00:00:00.000Z");
    let discoveryAttempts = 0;
    const supervisor = session("supervisor");
    const worker = { ...session("worker"), agent: "codex", metadata: { agentTransport: "agentapi" } } as any;
    const sessions = new Map([["supervisor", supervisor], ["worker", worker]]);
    const manager = { getSession: (id: string) => sessions.get(id),
      getAdapter: (id: string) => id === "worker" ? { deliversPromptsDirectly: () => false } : null,
      createSession: async () => worker,
      captureAgentapiCodexSessionIdFromPrompt: async () => { discoveryAttempts += 1; return false; } } as any;
    const service = new SessionDispatchService(store, manager, queue, () => {}, {
      now: () => now, nativeDiscoveryRetryInitialMs: 1_000, nativeDiscoveryTimeoutMs: 1_000,
    }, () => {}, inbox);
    const created = await service.create({ agent: "codex", prompt: "Build it", callbackEnabled: true,
      callbackSessionId: "supervisor" });

    await service.checkRunning();
    expect(discoveryAttempts).toBe(1);
    now = new Date(now.getTime() + 1_000);
    await service.checkRunning();
    expect(service.get(created.dispatchId)).toMatchObject({ state: "callback_pending", terminalStatus: "failed" });
    expect(service.getInbox("supervisor").callbacks[0]?.terminalMessage).toContain("native transcript");
  });

  test("retains successful delayed Codex native-session discovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "dispatch-native-success-")); roots.push(root);
    const queue = new PromptQueueStore(join(root, "queue.db"));
    const store = new SessionDispatchStore(join(root, "dispatch.db"));
    const inbox = new SessionDispatchInboxCoordinator(store);
    let now = new Date("2026-01-01T00:00:00.000Z");
    let discoveryAttempts = 0;
    const supervisor = session("supervisor");
    const worker = { ...session("worker"), agent: "codex", metadata: { agentTransport: "agentapi" } } as any;
    const sessions = new Map([["supervisor", supervisor], ["worker", worker]]);
    const manager = { getSession: (id: string) => sessions.get(id),
      getAdapter: (id: string) => id === "worker"
        ? { deliversPromptsDirectly: () => false, fetchStatus: async () => "stable", fetchMessages: async () => [] }
        : null,
      createSession: async () => worker,
      captureAgentapiCodexSessionIdFromPrompt: async () => {
        discoveryAttempts += 1;
        if (discoveryAttempts < 2) return false;
        worker.metadata.nativeAgentSession = { agent: "codex", sessionId: "native-worker",
          workingDirectory: "/repo", capturedAt: now.toISOString(), source: "agentapi" };
        return true;
      } } as any;
    const service = new SessionDispatchService(store, manager, queue, () => {}, {
      now: () => now, nativeDiscoveryRetryInitialMs: 1_000, nativeDiscoveryRetryMaxMs: 1_000,
    }, () => {}, inbox);
    const created = await service.create({ agent: "codex", prompt: "Build it", callbackEnabled: true,
      callbackSessionId: "supervisor" });

    await service.checkRunning();
    expect(service.get(created.dispatchId)).toMatchObject({ state: "running", nativeDiscoveryAttemptCount: 1,
      nativeDiscoveryLastError: "Codex native transcript is not available yet" });
    now = new Date(now.getTime() + 1_000);
    await service.checkRunning();
    expect(discoveryAttempts).toBe(2);
    expect(service.get(created.dispatchId)).toMatchObject({ state: "running", nativeDiscoveryAttemptCount: 2,
      nativeDiscoveryLastError: null });
  });
});

test("service handling clears obsolete wakes while closing an older callback preserves a late result", async () => {
  const f = fixture();
  const first = await f.service.create({ agent: "claude", prompt: "Work 1", callbackEnabled: true, callbackSessionId: "supervisor" });
  await f.service.checkRunning();
  const claim = f.inbox.claimForStableSession("supervisor")!;
  const handled = f.service.acknowledge(first.dispatchId, "supervisor");
  expect(f.service.acknowledge(first.dispatchId, "supervisor").callbackAcknowledgedAt).toBe(handled.callbackAcknowledgedAt);
  expect(f.inbox.validateClaim(claim)).toBeFalse();
  expect(f.inbox.inspect("supervisor").wake?.state).toBe("resolved");
  const late = await f.service.create({ agent: "claude", prompt: "Work 2", callbackEnabled: true, callbackSessionId: "supervisor" });
  await f.service.checkRunning();
  f.service.close(first.dispatchId, "supervisor");
  expect(f.service.getInbox("supervisor").callbacks.map((record) => record.dispatchId)).toEqual([late.dispatchId]);
  expect(f.inbox.claimForStableSession("supervisor")).not.toBeNull();
});


describe("native SDK terminal callbacks", () => {
  test.each(["claude", "codex"])("%s waits for stable success and captures exactly one callback", async (agent) => {
    const f = fixture();
    const record = await f.service.create({ agent: agent as "claude" | "codex", prompt: "Work 1", callbackEnabled: true, callbackSessionId: "supervisor" });
    const worker = f.sessions.get(record.workerSessionId)!;
    worker.agent = agent;
    Object.assign(worker.metadata, { agentTransport: `${agent}-sdk`, nativeAgentSession: { agent, sessionId: "captured", workingDirectory: "/missing-native-transcript" } });
    let stable = false;
    f.adapters.set(worker.id, { deliversPromptsDirectly: () => true, fetchStatus: async () => stable ? "stable" : "running",
      fetchMessages: async () => [{ role: "user", content: "Work 1", createdAt: "2026-01-01T00:00:00Z" },
        { role: "assistant", content: stable ? "Final" : "Partial", createdAt: "2026-01-01T00:00:01Z" }] });
    await f.service.checkRunning();
    expect(f.service.getInbox("supervisor").callbacks).toHaveLength(0);
    stable = true;
    await f.service.checkRunning(); await f.service.checkRunning();
    expect(f.service.getInbox("supervisor").callbacks).toHaveLength(1);
    expect(f.service.get(record.dispatchId, "supervisor")).toMatchObject({ terminalStatus: "completed", terminalMessage: "Final" });
    expect(f.requested).toHaveBeenCalledTimes(1);
  });

  test.each(["Agent turn interrupted.", "Claude SDK turn failed"])("%s yields one failed callback instead of partial success", async (error) => {
    const f = fixture();
    const record = await f.service.create({ agent: "claude", prompt: "Work 1", callbackEnabled: true, callbackSessionId: "supervisor" });
    const worker = f.sessions.get(record.workerSessionId)!;
    worker.agent = "claude";
    Object.assign(worker.metadata, { agentTransport: "claude-sdk" });
    f.adapters.set(worker.id, { deliversPromptsDirectly: () => true, fetchStatus: async () => "stable",
      fetchMessages: async () => [{ role: "user", content: "Work 1", createdAt: "2026-01-01T00:00:00Z" },
        { role: "assistant", content: "Partial", createdAt: "2026-01-01T00:00:01Z" },
        { role: "agent-error", content: error, createdAt: "2026-01-01T00:00:02Z" }] });
    await f.service.checkRunning(); await f.service.checkRunning();
    expect(f.service.getInbox("supervisor").callbacks).toHaveLength(1);
    expect(f.service.get(record.dispatchId, "supervisor")).toMatchObject({ terminalStatus: "failed", terminalMessage: error });
  });
});


test("overload/Continue/archive recovery keeps one worker and transfers its final callback once", async () => {
  const f = fixture();
  const parent = f.sessions.get("supervisor")!;
  parent.metadata.nativeAgentSession = { agent: "codex", sessionId: "native-parent", workingDirectory: "/repo" };
  const dispatch = await f.service.create({ agent: "claude", prompt: "Work 1", callbackEnabled: true,
    callbackSessionId: "supervisor", reportingContext: { threadId: "origin-thread" } });
  let workerStatus = "running";
  f.adapters.get(dispatch.workerSessionId).fetchStatus = async () => workerStatus;
  await f.service.checkRunning();
  expect(f.store.get(dispatch.dispatchId)?.state).toBe("running");
  const turnStore = new DirectChatTurnStore(join(f.root, "turns.db"));
  const interceptStore = new ChatInterceptStateStore(join(f.root, "turns.db"));
  const at = new Date().toISOString();
  const intercept = interceptStore.upsertMessage({ routingKey: "route", subscriptionId: "sub",
    agentId: "profile", workspaceOwnerNpub: "npub1owner", workspaceId: "workspace", sourceAppNpub: "app",
    towerServiceNpub: "tower", channelId: "channel", threadId: "origin-thread", botNpub: "agent", messageId: "m1", at }).record;
  interceptStore.save({ ...intercept, sessionId: "supervisor", state: "active" });
  turnStore.save({ turnId: "accepted-turn", routingKey: "route", sourceMessageIds: ["m1"], clientRequestId: "original",
    replyBody: null, publishedMessageId: null, state: "awaiting_reply", createdAt: at, updatedAt: at,
    sessionId: "supervisor", prompt: "Accepted work, overload, Continue; awaiting worker", promptType: "direct_chat",
    threadId: "origin-thread", agentNpub: "agent" });
  f.queue.addPrompt("supervisor", { content: "Inspect worker, do not repeat accepted side effects" });
  const archive = { ...parent, archivedAt: new Date().toISOString() };
  f.sessions.delete("supervisor");
  const replacement = session("replacement");
  replacement.metadata = { ...parent.metadata, resumedFromWingmanSessionId: "supervisor" };
  f.sessions.set("replacement", replacement);
  const deps = { manager: { getSession: (id: string) => f.sessions.get(id) }, archiveStore: { getArchivedSession: () => archive },
    dispatchStore: f.store, promptQueueStore: f.queue, turnStore, interceptStore };
  turnStore.markFailed("accepted-turn", "session_missing", "Archived without a verified final");
  expect(() => rebindNativeDirectChatRecovery({ ...replacement, npub: "npub1other",
    metadata: { ...replacement.metadata, ownerNpub: "npub1other" } }, deps)).toThrow("across owners");
  expect(f.store.get(dispatch.dispatchId)?.callbackSessionId).toBe("supervisor");
  rebindNativeDirectChatRecovery(replacement, deps);
  rebindNativeDirectChatRecovery(replacement, deps);
  expect(turnStore.get("accepted-turn")).toMatchObject({ sessionId: "replacement", state: "awaiting_reply",
    replyBody: null, prompt: "Accepted work, overload, Continue; awaiting worker" });
  expect(turnStore.getPending("route")?.turnId).toBe("accepted-turn");
  expect(turnStore.get("accepted-turn:status:recovery")?.threadId).toBe("origin-thread");
  expect(f.queue.getSessionQueue("replacement")).toHaveLength(1);
  expect(f.queue.getSessionQueue("supervisor")).toHaveLength(0);
  workerStatus = "stable";
  await f.service.checkRunning();
  await f.service.checkRunning();
  const reopened = new SessionDispatchStore(join(f.root, "dispatch.db"));
  expect(reopened.get(dispatch.dispatchId)).toMatchObject({ workerSessionId: "worker-1", callbackSessionId: "replacement",
    state: "callback_pending", terminalStatus: "completed", terminalMessage: "Done 1" });
  expect(f.createSession).toHaveBeenCalledTimes(1);
  expect(f.service.getInbox("replacement").callbacks).toHaveLength(1);
  expect(f.requested).toHaveBeenCalledTimes(1);
  f.service.acknowledge(dispatch.dispatchId, "replacement");
  f.service.close(dispatch.dispatchId, "replacement");
  expect(f.service.getInbox("replacement").callbacks).toHaveLength(0);
  turnStore.close();
});

describe("SessionDispatchService strict-inbox worker origin", () => {
  test("snapshots the supervising session's origin for the worker before its first prompt is queued", async () => {
    const calls: Array<[string, string, number]> = [];
    const f = fixture({ snapshotOrigin: (parent, workerSessionId) => { calls.push([parent.id, workerSessionId, f.queue.getQueueCount(workerSessionId)]); } });
    const record = await f.service.create({ agent: "codex", prompt: "Work", callbackEnabled: true, callbackSessionId: "supervisor" });
    expect(calls).toEqual([["supervisor", record.workerSessionId, 0]]);
    expect(f.queue.getQueueCount(record.workerSessionId)).toBe(1);
  });

  test("a failed snapshot fails the dispatch and queues no prompt", async () => {
    const f = fixture({ snapshotOrigin: () => { throw new Error("origin store unavailable"); } });
    await expect(f.service.create({ agent: "codex", prompt: "Work", callbackEnabled: true, callbackSessionId: "supervisor" }))
      .rejects.toThrow("origin store unavailable");
    expect(f.store.list({})[0]).toMatchObject({ state: "failed" });
    expect(f.queue.getQueueCount("worker-1")).toBe(0);
  });
});
