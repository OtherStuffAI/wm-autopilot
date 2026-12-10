import { TopicsRefusal, type TopicsConfig } from "./config";
import type { TopicStore } from "./store";
import { TopicsRequestError, type Json, type TopicsTransport } from "./transport";

export const FULL_REFRESH_MS = 24 * 60 * 60 * 1000;
export const AUTO_REFRESH_MS = 5 * 60 * 1000;
const OVERLAP_MS = 10 * 60 * 1000;
const PAGE = 200;
const TABLES = ["cos_topics", "cos_evidence"] as const;

export interface RefreshStats {
  mode: "full" | "delta";
  topicsRead: number;
  evidenceRead: number;
  removed: number;
  pages: number;
  durationMs: number;
  schemaVersion: string;
  hasKeywordsColumn: boolean;
}

const appBase = (workspaceId: string, appNpub: string) => `/api/v5/workspaces/${encodeURIComponent(workspaceId.toLowerCase())}/apps/${encodeURIComponent(appNpub)}`;

/** True when the local copy is missing, never fully read, or its last full read is over a day old (deletions are only seen on a full read). */
export function needsFullRefresh(store: TopicStore, now = Date.now()): boolean {
  const last = Date.parse(store.getMeta("last_full_at") ?? "");
  return !Number.isFinite(last) || now - last >= FULL_REFRESH_MS;
}

export function indexAgeMs(store: TopicStore, now = Date.now()): number | null {
  const last = Date.parse(store.getMeta("last_indexed_at") ?? "");
  return Number.isFinite(last) ? now - last : null;
}

/**
 * Reads cos_topics and cos_evidence through the supported App Data table query (keyset pages ordered by changed_at) into the
 * local copy. A delta read overlaps the previous cursor so a commit in flight is never missed; a full read also drops rows the
 * server no longer returns. 401/403/404 clear the copy: access was lost.
 */
export async function refreshIndex(input: {
  store: TopicStore;
  transport: TopicsTransport;
  config: TopicsConfig;
  appNpub: string;
  full?: boolean;
  now?: () => number;
}): Promise<RefreshStats> {
  const { store, transport, config, appNpub } = input;
  const now = input.now ?? Date.now;
  const started = now();
  const base = appBase(config.workspaceId, appNpub);
  let capabilities: Json;
  try {
    // The unversioned read names the installed storage manifest; the versioned read lists that manifest's tables.
    const installed = await transport.request("GET", `${base}/capabilities`);
    capabilities = await transport.request("GET", `${base}/capabilities`, undefined, { "x-nstack-app-data-manifest-version": String(installed.storage_manifest_version ?? "") });
  } catch (error) {
    throw accessOr(error, store);
  }
  const byName = new Map<string, Json>((capabilities.tables ?? []).map((t: Json) => [t.name, t]));
  for (const table of TABLES) {
    if (byName.get(table)?.binding?.state !== "active") throw new TopicsRefusal("tables_not_active", `${table} is not an active App Data table in this workspace.`);
  }
  const schemaVersion = String(capabilities.storage_manifest_version ?? "");
  const headers = { "x-nstack-app-data-manifest-version": schemaVersion };
  const full = Boolean(input.full) || needsFullRefresh(store, now());
  const stats: RefreshStats = { mode: full ? "full" : "delta", topicsRead: 0, evidenceRead: 0, removed: 0, pages: 0, durationMs: 0, schemaVersion, hasKeywordsColumn: false };
  const cursors: Record<string, string | null> = {};

  for (const table of TABLES) {
    const stored = store.getMeta(`cursor_${table}`);
    const since = !full && stored ? new Date(Date.parse(stored) - OVERLAP_MS).toISOString() : null;
    const seen = new Set<string>();
    let maxChanged = stored;
    let after: string | undefined;
    const cursorsSeen = new Set<string>();
    for (let page = 0; page < 5000; page++) {
      const where: Json[] = [{ column: "container_id", op: "eq", value: config.channelId }];
      if (since) where.push({ column: "changed_at", op: "gt", value: since });
      let res: Json;
      try {
        res = await transport.request("POST", `${base}/tables/${table}/query`, { where, order: [{ column: "changed_at", direction: "asc" }], limit: PAGE, ...(after ? { after } : {}) }, headers);
      } catch (error) {
        throw accessOr(error, store);
      }
      if (!Array.isArray(res.rows)) throw new Error(`Incomplete ${table} query.`);
      stats.pages++;
      const rows = (res.rows as Json[]).filter((row) => row.container_id === config.channelId);
      if (table === "cos_topics" && rows.some((row) => "keywords_json" in row)) stats.hasKeywordsColumn = true;
      const key = table === "cos_topics" ? "topic_key" : "evidence_key";
      for (const row of rows) {
        seen.add(String(row[key]));
        if (typeof row.changed_at === "string" && (!maxChanged || Date.parse(row.changed_at) > Date.parse(maxChanged))) maxChanged = row.changed_at;
      }
      const result = table === "cos_topics" ? store.applyTopicRows(rows) : store.applyEvidenceRows(rows);
      if (table === "cos_topics") stats.topicsRead += rows.length; else stats.evidenceRead += rows.length;
      stats.removed += result.removed;
      if (!res.has_more) break;
      if (!res.after || cursorsSeen.has(res.after) || rows.length === 0) throw new Error(`Invalid ${table} pagination cursor.`);
      cursorsSeen.add(res.after);
      after = res.after;
    }
    if (full) {
      stats.removed += store.retainOnly(table === "cos_topics" ? "topics" : "evidence", seen);
    }
    cursors[table] = maxChanged;
  }
  const finished = new Date(now()).toISOString();
  for (const table of TABLES) if (cursors[table]) store.setMeta(`cursor_${table}`, cursors[table]!);
  store.setMeta("last_indexed_at", finished);
  if (full) store.setMeta("last_full_at", finished);
  store.setMeta("schema_version", schemaVersion);
  if (full || stats.hasKeywordsColumn) store.setMeta("has_keywords_column", stats.hasKeywordsColumn ? "1" : "0");
  stats.durationMs = now() - started;
  return stats;
}

function accessOr(error: unknown, store: TopicStore): unknown {
  if (error instanceof TopicsRequestError && [401, 403, 404].includes(error.status)) {
    store.clear();
    return new TopicsRefusal("access_lost", `Access to the topic index was lost (${error.status} ${error.code}); the local copy was cleared.`);
  }
  return error;
}
