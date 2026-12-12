import { beforeEach, describe, expect, mock, test } from "bun:test";

let registeredStore = null;
let liveQueryObservers = [];

const patchSessionMock = mock();
const fetchSessionApiMock = mock();
const getAllMock = mock(async () => []);
const upsertManyMock = mock(async () => {});
const clearMock = mock(async () => {});
const attentionGetAllMock = mock(async () => []);
const attentionReconcileMock = mock(async () => []);
const attentionMarkViewedMock = mock(async () => null);
const fetchSessionsApiMock = mock(async () => ({
  sessions: [],
  identities: [],
  filters: { npubs: [] },
}));

mock.module("/vendor/alpinejs/module.esm.js", () => ({
  default: {
    store(name, value) {
      if (name !== "sessions") {
        throw new Error(`Unexpected store registration: ${name}`);
      }
      registeredStore = value;
    },
  },
}));

mock.module("../live/db.js", () => ({
  Dexie: {
    liveQuery(callback) {
      return {
        subscribe(observer) {
          liveQueryObservers.push(observer);
          void callback();
          return { unsubscribe() {} };
        },
      };
    },
  },
  ApiSessionStore: {
    getAll: getAllMock,
    upsertMany: upsertManyMock,
    clear: clearMock,
    remove: mock(),
    patchSession: patchSessionMock,
  },
  SessionAttentionStore: {
    getAll: attentionGetAllMock,
    reconcile: attentionReconcileMock,
    markViewed: attentionMarkViewedMock,
  },
}));

mock.module("../services/sessions.js", () => ({
  fetchSessionsApi: fetchSessionsApiMock,
  fetchSessionApi: fetchSessionApiMock,
}));

const { initSessionsStore } = await import("./store.js");

describe("sessions store", () => {
  beforeEach(() => {
    registeredStore = null;
    liveQueryObservers = [];
    getAllMock.mockClear();
    upsertManyMock.mockClear();
    clearMock.mockClear();
    attentionGetAllMock.mockClear();
    attentionReconcileMock.mockClear();
    attentionMarkViewedMock.mockClear();
    fetchSessionsApiMock.mockClear();
    getAllMock.mockResolvedValue([]);
    upsertManyMock.mockImplementation(async (items) => getAllMock.mockResolvedValue(items));
    fetchSessionsApiMock.mockResolvedValue({
      sessions: [],
      identities: [],
      filters: { npubs: [] },
    });
  });

  test("notifies render subscribers when liveQuery updates items", async () => {
    const onItemsChanged = mock(() => {});
    initSessionsStore({
      showToast: mock(() => {}),
      getIdentity: () => ({ npub: "npub1viewer" }),
      onItemsChanged,
      syncOnInit: false,
    });

    await registeredStore.init();
    liveQueryObservers[0]?.next([{ id: "session-1", startedAt: "2026-06-13T01:00:00.000Z" }]);

    expect(onItemsChanged).toHaveBeenCalledWith([
      { id: "session-1", startedAt: "2026-06-13T01:00:00.000Z" },
    ]);
  });

  test("notifies only after the initial server completion baseline", async () => {
    const onSessionCompleted = mock(() => {});
    fetchSessionsApiMock
      .mockResolvedValueOnce({
        sessions: [{ id: "session-1", status: "running", agentRuntimeStatus: "running" }],
        identities: [],
        filters: { npubs: [] },
      })
      .mockResolvedValueOnce({
        sessions: [{ id: "session-1", status: "running", agentRuntimeStatus: "stable" }],
        identities: [],
        filters: { npubs: [] },
      });
    attentionReconcileMock
      .mockResolvedValueOnce(["session-1"])
      .mockResolvedValueOnce(["session-1"]);

    initSessionsStore({
      showToast: mock(() => {}),
      getIdentity: () => ({ npub: "npub1viewer" }),
      onSessionCompleted,
      syncOnInit: false,
    });

    await registeredStore.sync();
    expect(onSessionCompleted).not.toHaveBeenCalled();
    await registeredStore.sync();
    expect(onSessionCompleted).toHaveBeenCalledTimes(1);
  });

  test("notifies render subscribers after explicit API sync", async () => {
    const onItemsChanged = mock(() => {});
    fetchSessionsApiMock.mockResolvedValueOnce({
      sessions: [{ id: "session-2", status: "running", startedAt: "2026-06-13T02:00:00.000Z" }],
      identities: [],
      filters: { npubs: [] },
    });

    initSessionsStore({
      showToast: mock(() => {}),
      getIdentity: () => ({ npub: "npub1viewer" }),
      onItemsChanged,
      syncOnInit: false,
    });

    await registeredStore.sync();

    expect(onItemsChanged).toHaveBeenCalledWith([
      { id: "session-2", status: "running", startedAt: "2026-06-13T02:00:00.000Z" },
    ]);
  });
});

test("a superseded snapshot and late lifecycle results cannot resurrect a session", async () => {
  initSessionsStore({ getIdentity: () => ({}), syncOnInit: false });
  const old = Promise.withResolvers();
  const latest = Promise.withResolvers();
  fetchSessionsApiMock.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
  const first = registeredStore.sync();
  const second = registeredStore.sync();
  await registeredStore.applyEvent({ type: "session-deleted", sessionId: "a" });
  await registeredStore.applyEvent({ type: "session-stopped", sessionId: "b", status: "running" });
  latest.resolve({ sessions: [{ id: "a", status: "running" }, { id: "b", status: "running" }] });
  await second;
  old.resolve({ sessions: [{ id: "a", status: "running" }] });
  expect(await first).toBe(false);
  expect(registeredStore.items).toEqual([{ id: "b", status: "stopped", agentRuntimeStatus: "running" }]);
  expect(registeredStore.fresh).toBe(true);
});

test("a late detail response cannot change a stopped row", async () => {
  initSessionsStore({ getIdentity: () => ({}), syncOnInit: false });
  patchSessionMock.mockClear();
  const response = Promise.withResolvers();
  fetchSessionApiMock.mockReturnValueOnce(response.promise);
  const detail = registeredStore.refreshDetails("a");
  await registeredStore.applyEvent({ type: "session-stopped", sessionId: "a" });
  response.resolve({ id: "a", status: "running", model: "stale" });
  await detail;
  expect(patchSessionMock.mock.calls).toEqual([["a", { status: "stopped" }]]);
});
