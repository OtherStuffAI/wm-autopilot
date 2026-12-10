import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Json } from "./transport";

export interface TopicRecord {
  key: string;
  name: string;
  kind: string;
  aliases: string[];
  keywords: string[];
  description: string;
  purpose: string;
  role: string | null;
  archived: boolean;
  broaderTopicId: string | null;
  topicUpdatedAt: string | null;
  lastHumanActivityAt: string | null;
  meaningfulActivityAt: string | null;
  changedAt: string | null;
  sourceOrigin: string | null;
}

export interface EvidenceRecord {
  key: string;
  topicKey: string;
  sourceType: string;
  recordId: string;
  channelId: string | null;
  channelName: string | null;
  threadId: string | null;
  title: string;
  explanation: string;
  scoreBp: number;
  status: string;
  pinned: boolean;
  sourceTime: string | null;
  ingestedAt: string | null;
  authorKind: string;
  changedAt: string | null;
}

const parseJson = (text: unknown): Json => {
  try { const value = typeof text === "string" && text ? JSON.parse(text) : {}; return value && typeof value === "object" && !Array.isArray(value) ? value : {}; } catch { return {}; }
};
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()) : []);
const iso = (value: unknown): string | null => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
};

const parseArray = (text: unknown): unknown[] => {
  try { const value = typeof text === "string" && text ? JSON.parse(text) : []; return Array.isArray(value) ? value : []; } catch { return []; }
};
/** Keywords are plain strings, or objects carrying provenance ({keyword, provenance}); both reduce to the words. */
const keywordWords = (items: unknown[]): string[] =>
  items.map((k) => (typeof k === "string" ? k : k && typeof k === "object" ? ((k as Json).keyword ?? (k as Json).text) : null))
    .filter((k): k is string => typeof k === "string" && k.trim() !== "").map((k) => k.trim());

/** keywords_json arrives in manifest v5; before then it is absent and the topic is searchable by its other fields. */
export function topicFromRow(row: Json): TopicRecord {
  const body = parseJson(row.body_json);
  return {
    key: String(row.topic_key),
    name: String(row.name ?? row.topic_key),
    kind: String(row.kind ?? ""),
    aliases: strings(parseArray(row.aliases_json)),
    keywords: [...new Set(keywordWords(parseArray(row.keywords_json)))],
    description: String(row.description ?? ""),
    purpose: typeof body.purpose === "string" ? body.purpose : "",
    role: typeof body.role === "string" ? body.role : null,
    archived: row.archived === true,
    broaderTopicId: typeof body.broader_topic_id === "string" ? body.broader_topic_id : null,
    topicUpdatedAt: iso(row.topic_updated_at),
    lastHumanActivityAt: iso(row.last_human_activity_at),
    meaningfulActivityAt: iso(body.meaningful_activity_at),
    changedAt: typeof row.changed_at === "string" ? row.changed_at : null,
    sourceOrigin: typeof row.source_origin === "string" ? row.source_origin : null,
  };
}

export function evidenceFromRow(row: Json): EvidenceRecord {
  const body = parseJson(row.body_json);
  const sourceTime = iso(body.source_event_at) ?? iso(body.source_edited_at) ?? iso(row.evidence_updated_at);
  const kind = row.source_author_kind;
  return {
    key: String(row.evidence_key),
    topicKey: String(row.topic_key),
    sourceType: String(row.source_type ?? ""),
    recordId: String(row.record_id ?? ""),
    channelId: row.channel_id ?? null,
    channelName: row.channel_name ?? null,
    threadId: row.thread_id ?? null,
    title: String(row.source_title ?? ""),
    explanation: String(row.explanation ?? ""),
    scoreBp: Number(row.score_bp) || 0,
    status: String(row.status ?? ""),
    pinned: row.pinned === true,
    sourceTime,
    ingestedAt: iso(body.ingested_at),
    authorKind: kind === "human" || kind === "agent" ? kind : "unknown",
    changedAt: typeof row.changed_at === "string" ? row.changed_at : null,
  };
}

/** A row that carries no content any more: deleted, pruned, hidden, or merged into another topic. */
export const topicIsGone = (row: Json): boolean => Boolean(row.deleted_at) || row.visible === false || Boolean(row.merged_into);
export const evidenceIsGone = (row: Json): boolean => Boolean(row.deleted_at) || row.visible === false || row.status === "deleted";

/** Private SQLite + FTS5 copy of the cohort's topic rows. The file and its directory are owner-only. */
export class TopicStore {
  readonly db: Database;

  constructor(readonly dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      for (const suffix of ["", "-wal", "-shm"]) if (existsSync(dbPath + suffix)) chmodSync(dbPath + suffix, 0o600);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS topics (
        key TEXT PRIMARY KEY, name TEXT NOT NULL, name_norm TEXT NOT NULL, kind TEXT NOT NULL,
        aliases_norm TEXT NOT NULL, keywords_norm TEXT NOT NULL, aliases_json TEXT NOT NULL, keywords_json TEXT NOT NULL,
        description TEXT NOT NULL, purpose TEXT NOT NULL, role TEXT, archived INTEGER NOT NULL, broader_topic_id TEXT,
        topic_updated_at TEXT, last_human_activity_at TEXT, meaningful_activity_at TEXT, changed_at TEXT, source_origin TEXT
      );
      CREATE TABLE IF NOT EXISTS evidence (
        key TEXT PRIMARY KEY, topic_key TEXT NOT NULL, source_type TEXT NOT NULL, record_id TEXT NOT NULL, channel_id TEXT,
        channel_name TEXT, thread_id TEXT, title TEXT NOT NULL, explanation TEXT NOT NULL, score_bp INTEGER NOT NULL,
        status TEXT NOT NULL, pinned INTEGER NOT NULL, source_time TEXT, ingested_at TEXT, author_kind TEXT NOT NULL, changed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_evidence_topic ON evidence(topic_key);
      CREATE INDEX IF NOT EXISTS idx_topics_broader ON topics(broader_topic_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS topics_fts USING fts5(name, aliases, keywords, description, purpose, tokenize = 'porter unicode61');
      CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(title, explanation, tokenize = 'porter unicode61');
    `);
  }

  close(): void { this.db.close(); }

  getMeta(key: string): string | null {
    const row = this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
    return row?.value ?? null;
  }
  setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Empties the copy entirely (access loss, key change). */
  clear(): void {
    this.db.exec("DELETE FROM topics; DELETE FROM evidence; DELETE FROM topics_fts; DELETE FROM evidence_fts; DELETE FROM meta;");
  }

  applyTopicRows(rows: Json[]): { upserted: number; removed: number } {
    let upserted = 0;
    let removed = 0;
    this.db.transaction(() => {
      for (const row of rows) {
        if (topicIsGone(row)) { removed += this.removeTopic(String(row.topic_key)); continue; }
        this.upsertTopic(topicFromRow(row));
        upserted++;
      }
    })();
    return { upserted, removed };
  }

  applyEvidenceRows(rows: Json[]): { upserted: number; removed: number } {
    let upserted = 0;
    let removed = 0;
    this.db.transaction(() => {
      for (const row of rows) {
        if (evidenceIsGone(row)) { removed += this.removeEvidence(String(row.evidence_key)); continue; }
        this.upsertEvidence(evidenceFromRow(row));
        upserted++;
      }
    })();
    return { upserted, removed };
  }

  private upsertTopic(t: TopicRecord): void {
    const norm = (s: string) => s.toLowerCase().trim();
    this.db.query(`INSERT INTO topics(key,name,name_norm,kind,aliases_norm,keywords_norm,aliases_json,keywords_json,description,purpose,role,archived,broader_topic_id,topic_updated_at,last_human_activity_at,meaningful_activity_at,changed_at,source_origin)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET name=excluded.name,name_norm=excluded.name_norm,kind=excluded.kind,aliases_norm=excluded.aliases_norm,keywords_norm=excluded.keywords_norm,aliases_json=excluded.aliases_json,keywords_json=excluded.keywords_json,description=excluded.description,purpose=excluded.purpose,role=excluded.role,archived=excluded.archived,broader_topic_id=excluded.broader_topic_id,topic_updated_at=excluded.topic_updated_at,last_human_activity_at=excluded.last_human_activity_at,meaningful_activity_at=excluded.meaningful_activity_at,changed_at=excluded.changed_at,source_origin=excluded.source_origin`)
      .run(t.key, t.name, norm(t.name), t.kind, `|${t.aliases.map(norm).join("|")}|`, `|${t.keywords.map(norm).join("|")}|`, JSON.stringify(t.aliases), JSON.stringify(t.keywords), t.description, t.purpose, t.role, t.archived ? 1 : 0, t.broaderTopicId, t.topicUpdatedAt, t.lastHumanActivityAt, t.meaningfulActivityAt, t.changedAt, t.sourceOrigin);
    const rowid = (this.db.query("SELECT rowid AS id FROM topics WHERE key = ?").get(t.key) as { id: number }).id;
    this.db.query("DELETE FROM topics_fts WHERE rowid = ?").run(rowid);
    this.db.query("INSERT INTO topics_fts(rowid,name,aliases,keywords,description,purpose) VALUES(?,?,?,?,?,?)").run(rowid, t.name, t.aliases.join("\n"), t.keywords.join("\n"), t.description, t.purpose);
  }

  private upsertEvidence(e: EvidenceRecord): void {
    this.db.query(`INSERT INTO evidence(key,topic_key,source_type,record_id,channel_id,channel_name,thread_id,title,explanation,score_bp,status,pinned,source_time,ingested_at,author_kind,changed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET topic_key=excluded.topic_key,source_type=excluded.source_type,record_id=excluded.record_id,channel_id=excluded.channel_id,channel_name=excluded.channel_name,thread_id=excluded.thread_id,title=excluded.title,explanation=excluded.explanation,score_bp=excluded.score_bp,status=excluded.status,pinned=excluded.pinned,source_time=excluded.source_time,ingested_at=excluded.ingested_at,author_kind=excluded.author_kind,changed_at=excluded.changed_at`)
      .run(e.key, e.topicKey, e.sourceType, e.recordId, e.channelId, e.channelName, e.threadId, e.title, e.explanation, e.scoreBp, e.status, e.pinned ? 1 : 0, e.sourceTime, e.ingestedAt, e.authorKind, e.changedAt);
    const rowid = (this.db.query("SELECT rowid AS id FROM evidence WHERE key = ?").get(e.key) as { id: number }).id;
    this.db.query("DELETE FROM evidence_fts WHERE rowid = ?").run(rowid);
    this.db.query("INSERT INTO evidence_fts(rowid,title,explanation) VALUES(?,?,?)").run(rowid, e.title, e.explanation);
  }

  removeTopic(key: string): number {
    const row = this.db.query("SELECT rowid AS id FROM topics WHERE key = ?").get(key) as { id: number } | null;
    if (!row) return 0;
    this.db.query("DELETE FROM topics_fts WHERE rowid = ?").run(row.id);
    this.db.query("DELETE FROM topics WHERE key = ?").run(key);
    return 1;
  }
  removeEvidence(key: string): number {
    const row = this.db.query("SELECT rowid AS id FROM evidence WHERE key = ?").get(key) as { id: number } | null;
    if (!row) return 0;
    this.db.query("DELETE FROM evidence_fts WHERE rowid = ?").run(row.id);
    this.db.query("DELETE FROM evidence WHERE key = ?").run(key);
    return 1;
  }

  /** Full-read deletion pass: drops every local row the complete re-read did not see. */
  retainOnly(table: "topics" | "evidence", keys: Set<string>): number {
    const existing = (this.db.query(`SELECT key FROM ${table}`).all() as { key: string }[]).map((r) => r.key);
    let removed = 0;
    this.db.transaction(() => {
      for (const key of existing) if (!keys.has(key)) removed += table === "topics" ? this.removeTopic(key) : this.removeEvidence(key);
    })();
    return removed;
  }

  counts(): { topics: number; evidence: number } {
    return {
      topics: (this.db.query("SELECT count(*) AS n FROM topics").get() as { n: number }).n,
      evidence: (this.db.query("SELECT count(*) AS n FROM evidence").get() as { n: number }).n,
    };
  }
}
