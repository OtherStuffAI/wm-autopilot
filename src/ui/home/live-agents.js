import {
  createSessionTable,
  createSessionRow,
  formatSessionDirectoryDisplay,
  formatSessionStartedAt,
  getSessionDirectoryValue,
  sortSessions,
} from "./session-table.js";
import {
  countSessionsByHomeGroup,
  filterSessionsForHomeGroup,
  HOME_SESSION_GROUPS,
} from "./session-groups.js";
import { reconcileSessionRows, syncIdentityOptions } from "./session-rows.js";
import { createSessionGroupTabs } from "./session-group-tabs.js";
import { canResumeNativeAgentSession } from "./native-session-resume.js";
import { createBulkCloseAutoSessionsButton } from "./bulk-close-auto-sessions.js";
import { getSessionModelDisplay } from "../sessions/session-model-display.js";
import { resolveHomeSessionStatus } from "./session-status.js";
export { canResumeNativeAgentSession };

function shouldRenderSessionCards() {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 720px)").matches;
}

function renderSessionActions(target, session, deps) {
  const {
    getSessionPendingAction,
    isSessionActionPending,
    isSessionActive,
    resumeSession,
    resumeNativeSession,
    stopSession,
    deleteSession,
    withPendingSessionAction,
  } = deps;

  const pendingAction = getSessionPendingAction(session.id);
  const pending = isSessionActionPending(session.id);

  const resumeBtn = document.createElement("button");
  resumeBtn.className = "wm-button";
  resumeBtn.textContent = "View";
  resumeBtn.disabled = pending;
  resumeBtn.setAttribute("aria-label", `View session ${session.name || session.id}`);
  resumeBtn.addEventListener("click", () => resumeSession(session.id));
  target.append(resumeBtn);

  if (isSessionActive(session)) {
    const stopBtn = document.createElement("button");
    stopBtn.className = "wm-button secondary";
    if (pendingAction) {
      stopBtn.textContent = "Stopping…";
      stopBtn.dataset.state = "loading";
      stopBtn.setAttribute("aria-busy", "true");
    } else {
      stopBtn.textContent = "Stop";
    }
    stopBtn.disabled = pending;
    stopBtn.addEventListener("click", () => {
      void withPendingSessionAction(session.id, "stop", async () => {
        await stopSession(session.id);
      });
    });
    target.append(stopBtn);
    return;
  }

  if (canResumeNativeAgentSession(session)) {
    const nativeResumeBtn = document.createElement("button");
    nativeResumeBtn.className = "wm-button";
    nativeResumeBtn.textContent = "Resume";
    nativeResumeBtn.disabled = pending;
    nativeResumeBtn.setAttribute("aria-label", `Resume agent session for ${session.name || session.id}`);
    nativeResumeBtn.dataset.testid = "resume-native-session";
    nativeResumeBtn.addEventListener("click", () => {
      void withPendingSessionAction(session.id, "resume-native", async () => {
        await resumeNativeSession(session.id);
      });
    });
    target.append(nativeResumeBtn);
  }

  const deleteBtn = document.createElement("button");
  deleteBtn.className = "wm-button secondary";
  if (pendingAction) {
    deleteBtn.textContent = pendingAction === "stop"
      ? "Stopping…"
      : pendingAction === "resume-native"
        ? "Resuming…"
        : "Deleting…";
    deleteBtn.dataset.state = "loading";
    deleteBtn.setAttribute("aria-busy", "true");
  } else {
    deleteBtn.textContent = "Delete";
  }
  deleteBtn.disabled = pending;
  deleteBtn.addEventListener("click", () => {
    void withPendingSessionAction(session.id, "delete", async () => {
      await deleteSession(session.id);
    });
  });
  target.append(deleteBtn);
}

function createSessionCards(orderedSessions, deps) {
  const {
    state,
    getSessionDisplayName,
    promptRenameSession,
    isSessionActionPending,
    emptyLabel = 'No active sessions',
  } = deps;

  const cardsContainer = document.createElement("div");
  cardsContainer.className = "session-card-list";

  if (orderedSessions.length === 0) {
    const emptyCard = document.createElement("article");
    emptyCard.className = "session-card empty";
    emptyCard.textContent = emptyLabel;
    cardsContainer.append(emptyCard);
    return cardsContainer;
  }

  orderedSessions.forEach((session) => {
    const card = document.createElement("article");
    card.className = "session-card";

    const header = document.createElement("header");
    header.className = "session-card-header";

    const title = document.createElement("h3");
    title.textContent = getSessionDisplayName(session);

    const statusContainer = document.createElement("div");
    statusContainer.className = "session-status-container";

    const statusPresentation = resolveHomeSessionStatus(session);
    const status = document.createElement("span");
    status.className = "session-status";
    status.dataset.status = statusPresentation.key;
    status.textContent = statusPresentation.label;
    status.title = statusPresentation.description;
    status.setAttribute("aria-label", statusPresentation.description);
    statusContainer.append(status);

    const headerActions = document.createElement("div");
    headerActions.className = "session-card-header-actions";

    const editLink = document.createElement("button");
    editLink.type = "button";
    editLink.className = "wm-link-button session-card-edit";
    editLink.textContent = "Edit name";
    editLink.disabled = isSessionActionPending(session.id);
    editLink.addEventListener("click", (event) => {
      event.preventDefault();
      promptRenameSession(session);
    });

    headerActions.append(statusContainer, editLink);
    header.append(title, headerActions);
    card.append(header);

    const details = document.createElement("div");
    details.className = "session-card-details";

    function addDetail(label, value, title = value) {
      const item = document.createElement("div");
      item.className = "session-card-detail";

      const term = document.createElement("span");
      term.className = "session-card-detail-label";
      term.textContent = label;

      const desc = document.createElement("span");
      desc.className = "session-card-detail-value";
      desc.textContent = value ?? "-";
      if (title && title !== "-") {
        desc.title = title;
      }

      item.append(term, desc);
      details.append(item);
    }

    const directoryValue = getSessionDirectoryValue(session, state.config?.defaultDirectory);
    addDetail("Started", formatSessionStartedAt(session.startedAt));
    addDetail("Last updated", formatSessionStartedAt(session.lastUpdatedAt));
    addDetail("Directory", formatSessionDirectoryDisplay(directoryValue), directoryValue);
    addDetail("Agent", session.agent);
    const model = getSessionModelDisplay(session);
    addDetail(model.label, model.value, model.title);
    card.append(details);

    const actionRow = document.createElement("div");
    actionRow.className = "session-card-actions";
    renderSessionActions(actionRow, session, deps);
    card.append(actionRow);

    cardsContainer.append(card);
  });

  return cardsContainer;
}

export function createLiveAgentsSection(deps) {
  const {
    state,
    sessionsStore,
    openDialog,
    buildSessionFilterOptions,
    fetchSessions,
    bulkCloseStaleAutoSessions,
    openConfirmDialog,
    sessionSort,
    onSessionSortChange,
    sessionGroup,
    onSessionGroupChange,
    collapsible = true,
  } = deps;

  const liveCard = document.createElement("section");
  liveCard.className = "wm-card wm-home-live wm-home-quadrant";
  liveCard.dataset.collapsible = String(collapsible);

  const liveHeader = document.createElement("div");
  liveHeader.className = "wm-home-section-header wm-home-quadrant__header";
  if (collapsible) {
    liveHeader.setAttribute("role", "button");
    liveHeader.setAttribute("tabindex", "0");
  }

  const titleWrap = document.createElement("span");
  titleWrap.className = "wm-home-quadrant__title";

  const liveTitle = document.createElement("h2");
  liveTitle.textContent = "Live Sessions";

  const liveSessions = () => sessionsStore().filteredSessions.filter(deps.isSessionActive);
  const groupCounts = countSessionsByHomeGroup(liveSessions());
  const badge = document.createElement("span");
  badge.className = "wm-home-quadrant__badge";
  const freshness = document.createElement("span");
  freshness.setAttribute("role", "status");
  freshness.setAttribute("aria-live", "polite");
  freshness.dataset.testid = "session-freshness";
  titleWrap.append(liveTitle, badge, freshness);

  const collapseIcon = document.createElement("span");
  collapseIcon.className = "wm-home-quadrant__collapse";
  collapseIcon.setAttribute("aria-hidden", "true");
  collapseIcon.textContent = "▼";

  const liveContent = document.createElement("div");
  liveContent.className = "wm-home-live-content";
  liveContent.id = "live-agents-content";

  function setCollapsed(collapsed) {
    if (collapsed) {
      liveCard.dataset.collapsed = "true";
      liveContent.hidden = true;
      liveHeader.setAttribute("aria-expanded", "false");
      return;
    }
    delete liveCard.dataset.collapsed;
    liveContent.hidden = false;
    liveHeader.setAttribute("aria-expanded", "true");
  }

  if (collapsible) {
    liveHeader.addEventListener("click", () => {
      const currentlyCollapsed = liveCard.dataset.collapsed === "true";
      setCollapsed(!currentlyCollapsed);
    });
    liveHeader.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      event.preventDefault();
      const currentlyCollapsed = liveCard.dataset.collapsed === "true";
      setCollapsed(!currentlyCollapsed);
    });
  }

  liveHeader.append(titleWrap);
  if (collapsible) {
    liveHeader.append(collapseIcon);
  }
  liveCard.append(liveHeader);

  const actions = document.createElement("div");
  actions.className = "wm-actions";

  if (state.identity.isAdmin) {
    const filterContainer = document.createElement("div");
    filterContainer.className = "wm-session-filter";

    const filterLabel = document.createElement("label");
    filterLabel.textContent = "Identities";

    const filterSelect = document.createElement("select");
    filterSelect.setAttribute("aria-label", "Identities");
    filterSelect.dataset.testid = "session-identity";
    filterSelect.className = "wm-select";
    filterSelect.addEventListener("change", (event) => {
      const target = event.target;
      const value = target instanceof HTMLSelectElement && target.value ? target.value : "all";
      const store = sessionsStore();
      store.filters.npub = value;
      store.filters.initialized = true;
      liveContent.refreshSessions();
      void fetchSessions();
    });

    filterLabel.append(filterSelect);
    filterContainer.append(filterLabel);
    actions.append(filterContainer);
  }

  const launchBtn = document.createElement("button");
  launchBtn.className = "wm-button";
  launchBtn.textContent = "Launch Agent Session";
  launchBtn.addEventListener("click", openDialog);
  actions.append(launchBtn);

  actions.append(createBulkCloseAutoSessionsButton({
    closeSessions: bulkCloseStaleAutoSessions,
    confirmClose: openConfirmDialog,
    refreshSessions: fetchSessions,
    showToast: deps.showToast,
  }));

  const refreshBtn = document.createElement("button");
  refreshBtn.className = "wm-button secondary";
  refreshBtn.textContent = "Refresh";
  refreshBtn.title = "Refresh sessions";
  refreshBtn.addEventListener("click", () => {
    void fetchSessions();
  });
  actions.append(refreshBtn);

  const activeGroup = HOME_SESSION_GROUPS.some((group) => group.id === sessionGroup)
    ? sessionGroup
    : HOME_SESSION_GROUPS[0].id;
  const activeGroupDef =
    HOME_SESSION_GROUPS.find((group) => group.id === activeGroup) ?? HOME_SESSION_GROUPS[0];
  const groupTabs = createSessionGroupTabs(activeGroup, groupCounts, onSessionGroupChange);
  const cards = shouldRenderSessionCards();
  const rowDeps = {
    ...deps,
    renderSessionActions: (target, session) => renderSessionActions(target, session, deps),
    promptRenameSession: (session) => deps.promptRenameSession(sessionsStore().getById(session.id)),
    emptyLabel: activeGroupDef.emptyLabel,
  };
  const list = cards ? createSessionCards([], rowDeps) : createSessionTable([], rowDeps);
  const container = cards ? list : document.createElement("div");
  if (!cards) {
    container.className = "wm-table-container session-table-wrapper";
    container.append(list);
  }
  liveContent.append(groupTabs, actions, container);
  const rows = cards ? list : list.tBodies[0];
  const empty = rows.firstElementChild;
  const buildRow = (session) => cards
    ? createSessionCards([session], rowDeps).firstElementChild
    : createSessionRow(session, rowDeps);

  liveContent.refreshSessions = () => {
    const store = sessionsStore();
    const message = store.connected && store.fresh ? "" : "Reconnecting…";
    if (freshness.textContent !== message) freshness.textContent = message;
    const filter = actions.querySelector("select");
    if (filter) syncIdentityOptions(filter, buildSessionFilterOptions(), store.filters.npub);
    const sessions = liveSessions();
    const counts = countSessionsByHomeGroup(sessions);
    if (badge.textContent !== String(sessions.length)) {
      badge.textContent = String(sessions.length);
      badge.setAttribute("aria-label", `${sessions.length} live sessions`);
    }
    for (const tab of groupTabs.querySelectorAll("[data-group-id]")) {
      const count = tab.querySelector(".wm-home-session-group__count");
      const value = String(counts[tab.dataset.groupId]);
      if (count.textContent !== value) count.textContent = value;
    }
    const ordered = sortSessions(filterSessionsForHomeGroup(sessions, activeGroup), sessionSort, {
      ...deps,
      defaultDirectory: state.config?.defaultDirectory,
    });
    reconcileSessionRows(rows, ordered, buildRow, empty, deps);
  };
  liveContent.refreshSessions();
  liveCard.append(liveContent);
  setCollapsed(false);
  return liveCard;
}
