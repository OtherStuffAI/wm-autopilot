/**
 * Session Subscriber — SSE client for live session list updates.
 *
 * Apply ordered runtime events locally and reconcile membership on recovery.
 */

const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30_000;
const REFRESH_BACKSTOP_INTERVAL_MS = 60_000;

let eventSource = null;
let reconnectTimer = null;
let refreshTimer = null;
let reconnectAttempts = 0;
let onSessionEvent = null;
let onConnect = null;
let onConnectionStateChange = null;
let lastRefreshAt = 0;

/**
 * Start listening for session lifecycle events.
 *
 * @param {Function} callback — called with the event payload on each
 *   session-started / session-stopped / session-updated event.
 */
export function startSessionSubscriber(callbackOrOptions) {
  stopSessionSubscriber();
  const options = normalizeOptions(callbackOrOptions);
  onSessionEvent = options.onEvent;
  onConnect = options.onConnect;
  onConnectionStateChange = options.onConnectionStateChange;
  globalThis.document?.addEventListener("visibilitychange", wake);
  globalThis.window?.addEventListener("pageshow", restore);
  globalThis.window?.addEventListener("online", wake);
  globalThis.window?.addEventListener("offline", offline);
  startRefreshBackstop();
  connect();
}

/** Stop the subscriber and clean up. */
export function stopSessionSubscriber() {
  globalThis.document?.removeEventListener("visibilitychange", wake);
  globalThis.window?.removeEventListener("pageshow", restore);
  globalThis.window?.removeEventListener("online", wake);
  globalThis.window?.removeEventListener("offline", offline);
  onSessionEvent = null;
  onConnect = null;
  onConnectionStateChange = null;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  reconnectAttempts = 0;
  lastRefreshAt = 0;
}

function offline() {
  eventSource?.close();
  eventSource = null;
  onConnectionStateChange?.("disconnected");
}

function restore(event) {
  if (event.persisted) wake();
}

function wake() {
  if (document.hidden) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  onConnectionStateChange?.("disconnected");
  connect();
}

function connect() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }

  const source = new EventSource("/api/sessions/subscribe", { withCredentials: true });

  source.onopen = () => {
    if (source !== eventSource) return;
    console.log("[session-sub] Connected");
    reconnectAttempts = 0;
    markRefresh();
    onConnectionStateChange?.("connected");
    onConnect?.();
  };

  source.onmessage = (evt) => {
    if (source !== eventSource) return;
    try {
      const data = JSON.parse(evt.data);
      if (data.type && onSessionEvent) {
        onSessionEvent(data);
      }
    } catch {
      // ignore non-JSON (keepalive comments won't fire onmessage)
    }
  };

  source.onerror = () => {
    if (source !== eventSource) return;
    console.warn("[session-sub] Connection lost, scheduling reconnect");
    source.close();
    eventSource = null;
    onConnectionStateChange?.("disconnected");
    requestRefresh("disconnect");
    scheduleReconnect();
  };

  eventSource = source;
}

function markRefresh() {
  lastRefreshAt = Date.now();
}

function requestRefresh(reason) {
  const now = Date.now();
  if (now - lastRefreshAt < REFRESH_BACKSTOP_INTERVAL_MS) {
    return;
  }

  markRefresh();
  if (onSessionEvent) {
    onSessionEvent({ type: "session-refresh", reason });
    return;
  }
  onConnect?.();
}

function startRefreshBackstop() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }

  refreshTimer = setInterval(() => {
    if (globalThis.document?.hidden || (!onSessionEvent && !onConnect)) {
      return;
    }

    const readyState = eventSource?.readyState;
    if (!eventSource || readyState === EventSource.CLOSED) {
      requestRefresh("backstop-disconnected");
      return;
    }

    if (Date.now() - lastRefreshAt >= REFRESH_BACKSTOP_INTERVAL_MS) {
      requestRefresh("backstop-interval");
    }
  }, REFRESH_BACKSTOP_INTERVAL_MS);
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, reconnectAttempts), RECONNECT_MAX_MS);
  reconnectAttempts++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (onSessionEvent || onConnect || onConnectionStateChange) {
      connect();
    }
  }, delay);
}

function normalizeOptions(callbackOrOptions) {
  if (typeof callbackOrOptions === "function") {
    return {
      onEvent: callbackOrOptions,
      onConnect: null,
      onConnectionStateChange: null,
    };
  }

  if (callbackOrOptions && typeof callbackOrOptions === "object") {
    return {
      onEvent: typeof callbackOrOptions.onEvent === "function" ? callbackOrOptions.onEvent : null,
      onConnect: typeof callbackOrOptions.onConnect === "function" ? callbackOrOptions.onConnect : null,
      onConnectionStateChange:
        typeof callbackOrOptions.onConnectionStateChange === "function"
          ? callbackOrOptions.onConnectionStateChange
          : null,
    };
  }

  return {
    onEvent: null,
    onConnect: null,
    onConnectionStateChange: null,
  };
}

export function subscribeToSessionStore(store, fetchSessions, openArtifactPane) {
  let timer;
  let retry;
  let retryDelay = RECONNECT_BASE_MS;
  let generation = 0;
  const pending = new Map();
  // Events also arrive for identities excluded by the current filter.
  const membershipChecks = new Set();

  function reset() {
    generation++;
    clearTimeout(timer);
    clearTimeout(retry);
    timer = null;
    for (const handle of pending.values()) clearTimeout(handle);
    pending.clear();
  }

  async function refresh() {
    reset();
    const current = generation;
    await fetchSessions({ waitForActiveSessionDetails: false });
    if (current !== generation) return;
    if (store.connected && !store.fresh) {
      retry = setTimeout(refresh, retryDelay);
      retryDelay = Math.min(retryDelay * 2, RECONNECT_MAX_MS);
    } else {
      retryDelay = RECONNECT_BASE_MS;
    }
  }

  function schedule() {
    timer ??= setTimeout(refresh, 100);
  }

  function scheduleDetails(id) {
    if (pending.has(id)) return;
    const current = generation;
    pending.set(id, setTimeout(async () => {
      pending.delete(id);
      try {
        await store.refreshDetails(id);
      } catch (error) {
        if (current !== generation) return;
        console.warn("[session-sub] detail sync failed", error);
        schedule();
      }
    }, 2000));
  }

  startSessionSubscriber({
    onConnectionStateChange(state) {
      reset();
      membershipChecks.clear();
      retryDelay = RECONNECT_BASE_MS;
      store.setConnection(state === "connected");
    },
    onConnect: refresh,
    onEvent(event) {
      const { type, sessionId } = event;
      if (event.artifactIntent?.action === "open" && sessionId) openArtifactPane(sessionId);
      if (type === "session-refresh") membershipChecks.clear();
      if (type === "session-refresh" || type === "session-started") {
        schedule();
        return;
      }
      if (!sessionId) return;
      const current = generation;
      void store.applyEvent(event).catch((error) => {
        console.warn("[session-sub] event failed", error);
        if (current === generation) schedule();
      });
      if (type === "session-updated") {
        const session = store.getById(sessionId);
        if (!session || session.status === "starting") {
          const key = `${store.filters.npub}:${sessionId}:${session?.status}`;
          if (!membershipChecks.has(key)) schedule();
          membershipChecks.add(key);
        } else if (session.status === "running") {
          scheduleDetails(sessionId);
        }
      } else {
        clearTimeout(pending.get(sessionId));
        pending.delete(sessionId);
      }
    },
  });
  return () => {
    reset();
    stopSessionSubscriber();
    store.setConnection(false);
  };
}

// Initial login can finish after the app bootstrap has rendered the Home route.
export function bindSessionSubscription(identity, sessionsStore, fetchSessions, openArtifactPane) {
  let unsubscribe;
  function sync() {
    if (identity().authenticated) {
      unsubscribe ??= subscribeToSessionStore(sessionsStore(), fetchSessions, openArtifactPane);
    } else {
      disconnect();
    }
  }
  function disconnect() {
    const stop = unsubscribe;
    unsubscribe = null;
    stop?.();
  }
  window.addEventListener("wingman:identity-ui-state", sync);
  window.addEventListener("wingman:identity-logout", disconnect);
  sync();
}
