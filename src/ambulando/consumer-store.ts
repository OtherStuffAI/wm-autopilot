import { Database } from "bun:sqlite";
import { bindingKey, type AppRuntimeBinding } from "../app-data/client";
import type { VerifiedMessageSource } from "./message-source";

export interface Admission {
  intentKey: string;
  source: VerifiedMessageSource;
  state:
    | "pending"
    | "submitting"
    | "accepted"
    | "completed"
    | "revoked"
    | "failed";
  sessionId: string | null;
}
/** Explicit local database only. This module never opens production stores at import time. */
export class AmbulandoConsumerStore {
  private readonly db: Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS ambulando_consumer_state (
      binding TEXT PRIMARY KEY, cursor TEXT, access_revision TEXT);
      CREATE TABLE IF NOT EXISTS ambulando_admissions (
      binding TEXT NOT NULL, intent_key TEXT NOT NULL, source_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','submitting','accepted','completed','revoked','failed')), session_id TEXT,
      PRIMARY KEY(binding,intent_key));
      CREATE TABLE IF NOT EXISTS ambulando_commentary_intents(binding TEXT NOT NULL,event_key TEXT NOT NULL,intent_key TEXT NOT NULL,PRIMARY KEY(binding,event_key));
      CREATE TABLE IF NOT EXISTS ambulando_write_intents(binding TEXT NOT NULL,intent_key TEXT NOT NULL,fingerprint TEXT NOT NULL,body_json TEXT NOT NULL,PRIMARY KEY(binding,intent_key));
      CREATE TABLE IF NOT EXISTS ambulando_typed_inbox_targets(binding TEXT PRIMARY KEY,subscription_id TEXT NOT NULL,binding_json TEXT NOT NULL);`);
  }
  writeIntent(
    binding: AppRuntimeBinding,
    key: string,
  ): { fingerprint: string; body: string } | null {
    const row = this.db
      .query(
        "SELECT fingerprint,body_json FROM ambulando_write_intents WHERE binding=? AND intent_key=?",
      )
      .get(bindingKey(binding), key) as {
      fingerprint: string;
      body_json: string;
    } | null;
    return row ? { fingerprint: row.fingerprint, body: row.body_json } : null;
  }
  saveWriteIntent(
    binding: AppRuntimeBinding,
    key: string,
    fingerprint: string,
    body: string,
  ): void {
    this.db
      .query("INSERT OR IGNORE INTO ambulando_write_intents VALUES(?,?,?,?)")
      .run(bindingKey(binding), key, fingerprint, body);
    const saved = this.writeIntent(binding, key);
    if (saved?.fingerprint !== fingerprint || saved.body !== body)
      throw new Error("Write intent reused");
  }
  replaceWriteIntent(
    binding: AppRuntimeBinding,
    key: string,
    previous: string,
    replacement: string,
  ): void {
    const result = this.db
      .query(
        "UPDATE ambulando_write_intents SET body_json=? WHERE binding=? AND intent_key=? AND body_json=?",
      )
      .run(replacement, bindingKey(binding), key, previous);
    if (result.changes !== 1)
      throw new Error("Write intent replacement conflict");
  }
  commentaryIntent(
    binding: AppRuntimeBinding,
    eventKey: string,
  ): string | null {
    return (
      (
        this.db
          .query(
            "SELECT intent_key FROM ambulando_commentary_intents WHERE binding=? AND event_key=?",
          )
          .get(bindingKey(binding), eventKey) as { intent_key: string } | null
      )?.intent_key ?? null
    );
  }
  pinCommentaryIntent(
    binding: AppRuntimeBinding,
    eventKey: string,
    intentKey: string,
  ): void {
    this.db
      .query("INSERT OR IGNORE INTO ambulando_commentary_intents VALUES(?,?,?)")
      .run(bindingKey(binding), eventKey, intentKey);
    if (this.commentaryIntent(binding, eventKey) !== intentKey)
      throw new Error("Commentary intent allocation conflict");
  }
  clearCommentaryIntent(
    binding: AppRuntimeBinding,
    eventKey: string,
    intentKey: string,
  ): void {
    this.db
      .query(
        "DELETE FROM ambulando_commentary_intents WHERE binding=? AND event_key=? AND intent_key=?",
      )
      .run(bindingKey(binding), eventKey, intentKey);
  }
  /** Typed Inbox channels this install has served, so restart recovery can rebuild their clients. */
  saveTypedTarget(binding: AppRuntimeBinding, subscriptionId: string): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO ambulando_typed_inbox_targets VALUES(?,?,?)",
      )
      .run(bindingKey(binding), subscriptionId, JSON.stringify(binding));
  }
  typedTargets(): Array<{ subscriptionId: string; binding: AppRuntimeBinding }> {
    return (
      this.db
        .query(
          "SELECT subscription_id,binding_json FROM ambulando_typed_inbox_targets ORDER BY rowid",
        )
        .all() as Array<{ subscription_id: string; binding_json: string }>
    ).map((row) => ({
      subscriptionId: row.subscription_id,
      binding: JSON.parse(row.binding_json) as AppRuntimeBinding,
    }));
  }
  close(): void {
    this.db.close();
  }
  state(binding: AppRuntimeBinding): {
    cursor: string | null;
    accessRevision: string | null;
  } {
    const row = this.db
      .query(
        "SELECT cursor,access_revision FROM ambulando_consumer_state WHERE binding=?",
      )
      .get(bindingKey(binding)) as {
      cursor: string | null;
      access_revision: string | null;
    } | null;
    return {
      cursor: row?.cursor ?? null,
      accessRevision: row?.access_revision ?? null,
    };
  }
  /** Admission and opaque cursor progress commit together; durable pending work survives process exit. */
  admitPage(
    binding: AppRuntimeBinding,
    cursor: string,
    accessRevision: string,
    sources: VerifiedMessageSource[],
  ): void {
    this.db.transaction(() => {
      for (const source of sources) {
        if (source.recipientNpub !== binding.signerNpub)
          throw new Error("Admission recipient mismatch");
        const intent = `${source.eventId}:${source.rowVersion}:${source.recipientNpub}`;
        const existing = this.get(binding, intent);
        if (
          existing &&
          JSON.stringify(existing.source) !== JSON.stringify(source)
        )
          throw new Error("Admission source changed");
        this.db
          .query(
            "INSERT OR IGNORE INTO ambulando_admissions(binding,intent_key,source_json,state) VALUES(?,?,?,'pending')",
          )
          .run(bindingKey(binding), intent, JSON.stringify(source));
      }
      this.db
        .query(`INSERT INTO ambulando_consumer_state(binding,cursor,access_revision) VALUES(?,?,?)
        ON CONFLICT(binding) DO UPDATE SET cursor=excluded.cursor,access_revision=excluded.access_revision`)
        .run(bindingKey(binding), cursor, accessRevision);
    })();
  }
  /** Idempotent durable recovery admission (e.g. after host outage or expired preparation lease) without moving cursor. */
  admitRecovered(
    binding: AppRuntimeBinding,
    intentKey: string,
    source: VerifiedMessageSource,
  ): boolean {
    if (source.recipientNpub !== binding.signerNpub)
      throw new Error("Admission recipient mismatch");
    const existing = this.get(binding, intentKey);
    if (existing) {
      if (JSON.stringify(existing.source) !== JSON.stringify(source))
        throw new Error("Admission source changed");
      return false;
    }
    const result = this.db
      .query(
        "INSERT OR IGNORE INTO ambulando_admissions(binding,intent_key,source_json,state) VALUES(?,?,?,'pending')",
      )
      .run(bindingKey(binding), intentKey, JSON.stringify(source));
    return result.changes === 1;
  }
  reset(binding: AppRuntimeBinding): void {
    this.db
      .query(
        "UPDATE ambulando_consumer_state SET cursor=NULL,access_revision=NULL WHERE binding=?",
      )
      .run(bindingKey(binding));
  }
  get(binding: AppRuntimeBinding, intent: string): Admission | null {
    const row = this.db
      .query(
        "SELECT intent_key,source_json,state,session_id FROM ambulando_admissions WHERE binding=? AND intent_key=?",
      )
      .get(bindingKey(binding), intent) as {
      intent_key: string;
      source_json: string;
      state: Admission["state"];
      session_id: string | null;
    } | null;
    return row
      ? {
          intentKey: row.intent_key,
          source: JSON.parse(row.source_json),
          state: row.state,
          sessionId: row.session_id,
        }
      : null;
  }
  pending(binding: AppRuntimeBinding): Admission[] {
    const rows = this.db
      .query(
        "SELECT intent_key FROM ambulando_admissions WHERE binding=? AND state IN ('pending','submitting','accepted') ORDER BY rowid LIMIT 100",
      )
      .all(bindingKey(binding)) as Array<{ intent_key: string }>;
    return rows.map((row) => this.get(binding, row.intent_key)!);
  }
  transition(
    binding: AppRuntimeBinding,
    intent: string,
    expected: Admission["state"],
    state: Admission["state"],
    sessionId: string | null = null,
  ): void {
    const result = this.db
      .query(
        "UPDATE ambulando_admissions SET state=?,session_id=COALESCE(?,session_id) WHERE binding=? AND intent_key=? AND state=?",
      )
      .run(state, sessionId, bindingKey(binding), intent, expected);
    if (result.changes !== 1) throw new Error("Admission state conflict");
  }
}
