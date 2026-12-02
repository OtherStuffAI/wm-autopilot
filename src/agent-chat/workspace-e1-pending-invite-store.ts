import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import type { Event } from "nostr-tools";

/**
 * Durable out-of-band invite acceptance state (in the existing E1 execution database).
 *
 * Holds only non-secret trusted pins and the exact signed IA/RP events: never the invite secret,
 * never key material. A row is written atomically BEFORE the RP is posted, so a crash or lost ack
 * never strands an accepted RP: recovery reposts the exact stored RP and then installs the grant
 * with `invite` trust from this pin.
 */

export type E1PendingInviteState = "rp_pending" | "rp_accepted" | "rp_refused" | "installed";

export interface E1PendingInvite {
  workspace_uuid: string;
  bot_pubkey: string;
  /** Owner who accepted the invite; recovery runs only on that owner's subscription (L2). */
  owner_npub: string;
  anchor_event_id: string;
  inviter_pubkey: string;
  epoch_manifest_digest: string;
  key_commitment: string;
  anchor_event: Event;
  rp_event: Event;
  state: E1PendingInviteState;
  refusal_code: string | null;
  created_at: string;
  updated_at: string;
}

type Row = Omit<E1PendingInvite, "anchor_event" | "rp_event"> & { anchor_event_json: string; rp_event_json: string };

function fromRow(row: Row): E1PendingInvite {
  const { anchor_event_json, rp_event_json, ...rest } = row;
  return { ...rest, anchor_event: JSON.parse(anchor_event_json), rp_event: JSON.parse(rp_event_json) };
}

export interface WorkspaceE1PendingInvites {
  /** Atomically records a new acceptance; returns false if this anchor already has a row (replay). */
  insertPending(input: Omit<E1PendingInvite, "state" | "refusal_code" | "created_at" | "updated_at">): boolean;
  get(workspaceUuid: string, botPubkey: string, anchorEventId: string): E1PendingInvite | null;
  hasAnchor(workspaceUuid: string, anchorEventId: string): boolean;
  listActive(workspaceUuid: string, botPubkey: string, ownerNpub: string): E1PendingInvite[];
  setState(workspaceUuid: string, botPubkey: string, anchorEventId: string, state: E1PendingInviteState, refusalCode?: string | null): void;
}

export class WorkspaceE1PendingInviteStore implements WorkspaceE1PendingInvites {
  private readonly db: Database;

  constructor(readonly filePath: string) {
    if (filePath !== ":memory:") mkdirSync(dirname(filePath), { recursive: true });
    this.db = new Database(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (filePath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS e1_pending_invites (
        workspace_uuid TEXT NOT NULL,
        bot_pubkey TEXT NOT NULL,
        anchor_event_id TEXT NOT NULL,
        inviter_pubkey TEXT NOT NULL,
        epoch_manifest_digest TEXT NOT NULL,
        key_commitment TEXT NOT NULL,
        anchor_event_json TEXT NOT NULL,
        rp_event_json TEXT NOT NULL,
        state TEXT NOT NULL,
        refusal_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_uuid, anchor_event_id)
      );
    `);
    // Rows created before owner binding carry '' and never match an owner (fail closed).
    const columns = this.db.query("PRAGMA table_info(e1_pending_invites)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "owner_npub")) {
      this.db.exec("ALTER TABLE e1_pending_invites ADD COLUMN owner_npub TEXT NOT NULL DEFAULT ''");
    }
  }

  insertPending(input: Omit<E1PendingInvite, "state" | "refusal_code" | "created_at" | "updated_at">): boolean {
    const now = new Date().toISOString();
    if (!input.owner_npub) throw new Error("Pending invite requires the accepting owner");
    const result = this.db.query(`INSERT OR IGNORE INTO e1_pending_invites
      (workspace_uuid, bot_pubkey, owner_npub, anchor_event_id, inviter_pubkey, epoch_manifest_digest, key_commitment,
       anchor_event_json, rp_event_json, state, refusal_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'rp_pending', NULL, ?, ?)`).run(
      input.workspace_uuid, input.bot_pubkey, input.owner_npub, input.anchor_event_id, input.inviter_pubkey, input.epoch_manifest_digest,
      input.key_commitment, JSON.stringify(input.anchor_event), JSON.stringify(input.rp_event), now, now,
    );
    return result.changes === 1;
  }

  get(workspaceUuid: string, botPubkey: string, anchorEventId: string): E1PendingInvite | null {
    const row = this.db.query("SELECT * FROM e1_pending_invites WHERE workspace_uuid = ? AND bot_pubkey = ? AND anchor_event_id = ?")
      .get(workspaceUuid, botPubkey, anchorEventId) as Row | null;
    return row ? fromRow(row) : null;
  }

  hasAnchor(workspaceUuid: string, anchorEventId: string): boolean {
    return this.db.query("SELECT 1 FROM e1_pending_invites WHERE workspace_uuid = ? AND anchor_event_id = ?").get(workspaceUuid, anchorEventId) !== null;
  }

  listActive(workspaceUuid: string, botPubkey: string, ownerNpub: string): E1PendingInvite[] {
    if (!ownerNpub) return [];
    return (this.db.query(`SELECT * FROM e1_pending_invites WHERE workspace_uuid = ? AND bot_pubkey = ? AND owner_npub = ?
      AND state IN ('rp_pending', 'rp_accepted') ORDER BY created_at ASC`).all(workspaceUuid, botPubkey, ownerNpub) as Row[]).map(fromRow);
  }

  setState(workspaceUuid: string, botPubkey: string, anchorEventId: string, state: E1PendingInviteState, refusalCode: string | null = null): void {
    this.db.query(`UPDATE e1_pending_invites SET state = ?, refusal_code = ?, updated_at = ?
      WHERE workspace_uuid = ? AND bot_pubkey = ? AND anchor_event_id = ?`)
      .run(state, refusalCode, new Date().toISOString(), workspaceUuid, botPubkey, anchorEventId);
  }

  close(): void {
    this.db.close();
  }
}
