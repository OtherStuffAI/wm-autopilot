// Keep action listeners, focused controls and the scroll container mounted.
function patchContents(current, next) {
  if (current.isEqualNode(next)) return;
  if (current.nodeType === Node.TEXT_NODE) {
    current.nodeValue = next.nodeValue;
    return;
  }
  for (const name of current.getAttributeNames()) {
    if (!next.hasAttribute(name)) current.removeAttribute(name);
  }
  for (const { name, value } of next.attributes) {
    if (current.getAttribute(name) !== value) current.setAttribute(name, value);
  }
  if (current.childNodes.length !== next.childNodes.length) {
    current.replaceChildren(...next.childNodes);
    return;
  }
  Array.from(next.childNodes).forEach((child, index) => {
    const previous = current.childNodes[index];
    if (previous.nodeName === child.nodeName) patchContents(previous, child);
    else previous.replaceWith(child);
  });
}

const signatures = new WeakMap();

export function reconcileSessionRows(parent, sessions, buildRow, empty, deps) {
  const ids = new Set(sessions.map((session) => session.id));
  const existing = new Map();
  for (const row of Array.from(parent.children)) {
    if (ids.has(row.dataset.sessionId)) existing.set(row.dataset.sessionId, row);
    else if (row !== empty || sessions.length) row.remove();
  }
  if (!sessions.length && !empty.parentNode) parent.append(empty);

  sessions.forEach((session, index) => {
    const signature = JSON.stringify([
      deps.getSessionDisplayName(session), session.name, session.status, session.agentRuntimeStatus,
      session.startedAt, session.lastUpdatedAt, session.workingDirectory, session.agent,
      session.model, session.runningModel, session.metadata?.agentTransport, deps.isSessionActionPending(session.id),
    ]);
    let row = existing.get(session.id);
    if (!row || signatures.get(row) !== signature) {
      const next = buildRow(session);
      next.dataset.sessionId = session.id;
      if (row) patchContents(row, next);
      else row = next;
      signatures.set(row, signature);
    }
    const before = parent.children[index];
    if (row === before) return;
    if (parent.moveBefore && row.isConnected && parent.isConnected) {
      parent.moveBefore(row, before ?? null);
    } else {
      const focused = row.contains(document.activeElement) ? document.activeElement : null;
      parent.insertBefore(row, before ?? null);
      focused?.focus({ preventScroll: true });
    }
  });
}

export function syncIdentityOptions(select, options, selected) {
  options.forEach(({ value, label }, index) => {
    const option = select.options[index];
    if (!option) select.add(new Option(label, value));
    else {
      if (option.value !== value) option.value = value;
      if (option.textContent !== label) option.textContent = label;
    }
  });
  while (select.length > options.length) select.remove(select.length - 1);
  if (select.value !== selected) select.value = selected;
}
