import Alpine from "/vendor/alpinejs/module.esm.js";
import { Dexie, ApiSessionStore, SessionAttentionStore } from "../live/db.js";
import { fetchSessionsApi, fetchSessionApi } from "../services/sessions.js";
import { resolveSessionOwnerNpub, sessionMatchesOwnerFilter } from "./ownership.js";
import { sortSessionsForTabs } from "./session-order.js";

/**
 * Normalize an npub value for comparison/filtering.
 * Returns null for empty/invalid values.
 */
function normaliseNpub(npub) {
  if (typeof npub !== "string") return null;
  const trimmed = npub.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Initialize the Sessions Alpine store.
 * Call once during app bootstrap (before Alpine.start).
 *
 * @param {Object} deps - External dependencies injected from app.js
 * @param {Function} deps.showToast - Toast notification function
 * @param {Function} deps.getIdentity - Returns current identity state object
 * @param {Function} [deps.onUnauthorized] - Called on 401 responses
 * @param {Function} [deps.onIdentityUpdate] - Called with identity updates from session data
 * @param {Function} [deps.onSessionCompleted] - Called for browser-observed completion transitions
 * @param {boolean} [deps.syncOnInit=true] - Whether init() should immediately sync from the API
 */
export function initSessionsStore({
  showToast,
  getIdentity,
  onUnauthorized,
  onIdentityUpdate,
  onItemsChanged,
  onSessionCompleted,
  syncOnInit = true,
}) {
  let snapshot;
  const details = new Map();
  Alpine.store("sessions", {
    connected: false,
    fresh: false,
    setConnection(connected) {
      details.clear();
      snapshot = null;
      this.connected = connected;
      this.fresh = false;
      onItemsChanged?.(this.items);
    },

    async refreshDetails(id) {
      const token = {};
      details.set(id, token);
      try {
        const session = await fetchSessionApi(id);
        if (details.get(id) !== token) return;
        if (session?.id !== id) throw new Error("Session detail unavailable");
        // Stream messages omit these fields. Never overwrite newer runtime events.
        const { lastUpdatedAt, model, runningModel } = session;
        await ApiSessionStore.patchSession(id, { lastUpdatedAt, model, runningModel });
      } finally {
        if (details.get(id) === token) details.delete(id);
      }
    },

    async applyEvent(event) {
      const { sessionId, type, status, name } = event;
      if (!sessionId) return;
      details.delete(sessionId);
      const deleted = type === "session-deleted";
      const stopped = type === "session-stopped";
      if (!deleted && !stopped && type !== "session-updated") return;
      const changes = stopped ? { status: "stopped" } : {};
      if (status === "running" || status === "stable") changes.agentRuntimeStatus = status;
      if (typeof name === "string") changes.name = name;
      // A snapshot already on the wire predates this ordered stream event.
      if (snapshot) {
        const prior = snapshot.events.get(sessionId);
        if (prior !== null) snapshot.events.set(sessionId, deleted ? null : { ...prior, ...changes });
      }
      try {
        if (deleted) await ApiSessionStore.remove(sessionId);
        else await ApiSessionStore.patchSession(sessionId, changes);
      } catch (error) {
        this.fresh = false;
        onItemsChanged?.(this.items);
        throw error;
      }
    },

    items: [],
    loading: false,
    initialized: false,
    activeSessionId: null,
    lastActiveSessionId: null,
    filters: {
      npub: "all",
      options: [],
      initialized: false,
    },
    identitySummaries: [],
    attentionById: {},
    _liveQuerySub: null,
    _attentionLiveQuerySub: null,
    _attentionReconcile: Promise.resolve(),
    _completionNotificationsReady: false,

    /** Load from Dexie cache instantly, then background-sync from API. */
    async init() {
      if (this.initialized) return;
      this.loading = true;

      try {
        // 1. Instant render from Dexie cache
        const cachedSessions = await ApiSessionStore.getAll();
        if (cachedSessions.length > 0) {
          this.items = sortSessionsForTabs(cachedSessions);
          console.log(`[sessions-store] Loaded ${cachedSessions.length} sessions from cache`);
        }

        // 2. Set up liveQuery so Dexie changes auto-update Alpine
        this._setupLiveQuery();
        this._setupAttentionLiveQuery();

        this.initialized = true;
        this.loading = false;

        // 3. Background-sync from server unless bootstrap owns the first fetch.
        if (syncOnInit) {
          void this.sync();
        }
      } catch (err) {
        console.error("[sessions-store] init failed:", err);
        this.loading = false;
      }
    },

    /** Subscribe to Dexie liveQuery on apiSessions table. */
    _setupLiveQuery() {
      if (this._liveQuerySub) {
        this._liveQuerySub.unsubscribe();
      }

      const observable = Dexie.liveQuery(() => ApiSessionStore.getAll());
      this._liveQuerySub = observable.subscribe({
        next: (sessions) => {
          this.items = sortSessionsForTabs(sessions);
          void this._queueAttentionReconcile(this.items);
          if (typeof onItemsChanged === "function") {
            onItemsChanged(this.items);
          }
        },
        error: (err) => {
          this.fresh = false;
          onItemsChanged?.(this.items);
          console.error("[sessions-store] liveQuery error:", err);
        },
      });
    },

    _setupAttentionLiveQuery() {
      if (this._attentionLiveQuerySub) {
        this._attentionLiveQuerySub.unsubscribe();
      }

      const observable = Dexie.liveQuery(() => SessionAttentionStore.getAll());
      this._attentionLiveQuerySub = observable.subscribe({
        next: (records) => {
          this.attentionById = Object.fromEntries(
            records.map((record) => [record.sessionId, record]),
          );
          if (typeof onItemsChanged === "function") {
            onItemsChanged(this.items);
          }
        },
        error: (err) => {
          console.error("[sessions-store] attention liveQuery error:", err);
        },
      });
    },

    _queueAttentionReconcile(sessions, { notify = this._completionNotificationsReady } = {}) {
      this._attentionReconcile = this._attentionReconcile
        .then(async () => {
          const completedSessionIds = await SessionAttentionStore.reconcile(sessions) ?? [];
          if (notify && typeof onSessionCompleted === "function") {
            completedSessionIds.forEach((sessionId) => {
              onSessionCompleted(this.getById(sessionId));
            });
          }
        })
        .catch((err) => console.error("[sessions-store] attention reconcile failed:", err));
      return this._attentionReconcile;
    },

    /**
     * Fetch fresh data from API and write to Dexie (triggers liveQuery).
     * Handles filter logic, identity updates, and cleanup.
     */
    async sync() {
      const identity = getIdentity();
      const request = { events: new Map() };
      details.clear();
      snapshot = request;
      const current = () => snapshot === request;

      if (!this.filters.initialized) {
        this.filters.npub = "all";
      }

      try {
        const activeFilter = this.filters.npub;
        const npubParam = activeFilter && activeFilter !== "all" ? activeFilter : undefined;
        const data = await fetchSessionsApi({ npub: npubParam });

        if (!current() || activeFilter !== this.filters.npub) return false;
        if (!Array.isArray(data?.sessions) || data.sessions.some((session) => !session?.id || !session.status)) {
          throw new Error("Invalid session snapshot");
        }

        // Handle 401
        if (data.unauthorized) {
          this.items = [];
          this.identitySummaries = [];
          this.filters.options = [];
          this.filters.npub = "all";
          this.filters.initialized = false;
          this.activeSessionId = null;
          this.lastActiveSessionId = null;
          await ApiSessionStore.clear();
          if (onUnauthorized) onUnauthorized();
          return false;
        }

        const sessions = data.sessions.flatMap((session) => {
          const update = request.events.get(session.id);
          if (update === null) return [];
          return [update ? { ...session, ...update } : session];
        });
        const orderedSessions = sortSessionsForTabs(sessions);
        const identities = Array.isArray(data.identities) ? data.identities : [];
        await ApiSessionStore.upsertMany(orderedSessions, current);
        if (!current()) return false;
        const cached = sortSessionsForTabs(await ApiSessionStore.getAll());
        if (!current()) return false;
        this.identitySummaries = identities;
        this.items = cached;
        this.fresh = true;
        await this._queueAttentionReconcile(cached);
        if (!current()) return false;
        this._completionNotificationsReady = true;

        // Process identity updates for the viewer
        if (onIdentityUpdate) {
          this._processIdentityUpdates(identity, identities, orderedSessions);
        }

        // Process filter options
        this._processFilters(data);

        // Clean up stale lastActiveSessionId
        const sessionIds = new Set(orderedSessions.map((s) => s.id));
        if (this.lastActiveSessionId && !sessionIds.has(this.lastActiveSessionId)) {
          this.lastActiveSessionId = null;
        }

        onItemsChanged?.(this.items);
        return true;
      } catch (err) {
        if (current()) {
          this.fresh = false;
          onItemsChanged?.(this.items);
          console.warn("[sessions-store] sync failed:", err);
        }
        return false;
      } finally {
        if (current()) snapshot = null;
      }
    },

    /** Extract identity updates (alias and ports) from session data. */
    _processIdentityUpdates(identity, identities, sessions) {
      const viewerNpub = normaliseNpub(identity.npub);
      if (!viewerNpub) return;

      const viewerSummary =
        identities.find((s) => s && typeof s.npub === "string" && s.npub === viewerNpub) ??
        identities.find(
          (s) =>
            s &&
            typeof s.normalizedNpub === "string" &&
            s.normalizedNpub === viewerNpub,
        ) ??
        null;

      const currentAlias =
        viewerSummary?.alias ??
        sessions.find(
          (s) => s && typeof s.npub === "string" && s.npub === viewerNpub,
        )?.identityAlias ??
        null;

      const update = { alias: currentAlias };

      if (viewerSummary && Object.prototype.hasOwnProperty.call(viewerSummary, "ports")) {
        update.ports = Array.isArray(viewerSummary.ports) ? viewerSummary.ports : [];
      }

      onIdentityUpdate(update);
    },

    /** Process filter options from API response. */
    _processFilters(data) {
      const filterPayload = data.filters && typeof data.filters === "object" ? data.filters : null;
      const npubOptions =
        filterPayload && Array.isArray(filterPayload.npubs) ? filterPayload.npubs : [];
      this.filters.options = npubOptions;

      const optionValues = new Set([
        "all",
        ...npubOptions
          .filter((o) => o && typeof o === "object" && typeof o.value === "string")
          .map((o) => o.value),
      ]);

      let nextFilter = this.filters.npub;
      if (
        filterPayload &&
        typeof filterPayload.active === "string" &&
        optionValues.has(filterPayload.active)
      ) {
        nextFilter = filterPayload.active;
      } else if (filterPayload && filterPayload.active === null) {
        nextFilter = "all";
      } else if (!optionValues.has(nextFilter)) {
        nextFilter = "all";
      }
      this.filters.npub = nextFilter;
      this.filters.initialized = true;
    },

    /** Set the active session ID. */
    setActive(sessionId) {
      if (this.activeSessionId !== sessionId) {
        this.lastActiveSessionId = this.activeSessionId;
        this.activeSessionId = sessionId;
      }
    },

    async markViewed(sessionId) {
      this._attentionReconcile = this._attentionReconcile
        .then(() => SessionAttentionStore.markViewed(sessionId))
        .catch((err) => console.error("[sessions-store] mark viewed failed:", err));
      await this._attentionReconcile;
    },

    /** Get a session by id from cached items. */
    getById(id) {
      return this.items.find((s) => s.id === id) ?? null;
    },

    /** Sessions filtered by current npub filter. */
    get filteredSessions() {
      const filter = this.filters.npub;
      if (!filter || filter === "all") return this.items;
      return this.items.filter(
        (s) => filter === "__anonymous__" ? !resolveSessionOwnerNpub(s) : sessionMatchesOwnerFilter(s, filter),
      );
    },

    /** Sessions currently running. */
    get runningSessions() {
      return this.items.filter(
        (s) => s.status === "running" || s.agentRuntimeStatus === "running",
      );
    },

    cleanup() {
      if (this._liveQuerySub) {
        this._liveQuerySub.unsubscribe();
        this._liveQuerySub = null;
      }
      if (this._attentionLiveQuerySub) {
        this._attentionLiveQuerySub.unsubscribe();
        this._attentionLiveQuerySub = null;
      }
    },
  });
}

export { Alpine };
