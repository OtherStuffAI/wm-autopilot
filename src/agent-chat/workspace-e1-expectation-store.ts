import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";

/**
 * Sticky encrypted-workspace expectation (ENC-04 F3, M5).
 *
 * Once a workspace is known to be encrypted, every guard treats it as encrypted regardless of
 * in-memory custody: lock, restart, missing keys or server silence only make execution refuse.
 *
 * Two kinds of facts are kept apart:
 * - **Verified pins** come only from the local keyring after it verified signed events (control-plane
 *   install/policy, boot restore). They are the cryptographic floor for restore and never decrease.
 * - **Observations** come from NStack state. They can mark a workspace encrypted and report a stricter
 *   mode, but they never become pins, so an unverified server cannot raise the floor.
 *
 * Opaque identifiers and generations only; no keys or plaintext.
 */

export type E1ExpectedMode = "encrypted_active" | "encrypted_paused";

export interface E1WorkspaceExpectation {
  workspace_uuid: string;
  observed_mode: E1ExpectedMode;
  observed_policy_generation: number;
  verified_policy_generation: number;
  verified_policy_event_id: string | null;
  verified_active_epoch: number | null;
  created_at: string;
  updated_at: string;
}

export interface E1ObservedServerState {
  mode: string;
  policy_generation?: number | string | null;
  policy_event_id?: string | null;
}

export type E1ObservationResult =
  | { status: "standard" }
  | { status: "encrypted"; expectation: E1WorkspaceExpectation }
  | { status: "conflict"; reason: string; expectation: E1WorkspaceExpectation };

type Row = Omit<E1WorkspaceExpectation, "observed_mode"> & { observed_mode: string };

function isEncryptedMode(mode: unknown): mode is E1ExpectedMode {
  return mode === "encrypted_active" || mode === "encrypted_paused";
}

function toInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d{1,15}$/.test(value)) return Number(value);
  return null;
}

function fromRow(row: Row): E1WorkspaceExpectation {
  return {
    ...row,
    observed_mode: isEncryptedMode(row.observed_mode) ? row.observed_mode : "encrypted_paused",
    observed_policy_generation: Number(row.observed_policy_generation),
    verified_policy_generation: Number(row.verified_policy_generation),
    verified_active_epoch: row.verified_active_epoch === null ? null : Number(row.verified_active_epoch),
  };
}

export class WorkspaceE1ExpectationStore {
  private readonly db: Database;
  private firstMarkListener: ((workspaceUuid: string) => void) | null = null;

  /** Invoked once when a workspace is first marked encrypted (any source), e.g. to stop native sessions. */
  setFirstMarkListener(listener: ((workspaceUuid: string) => void) | null): void {
    this.firstMarkListener = listener;
  }

  constructor(readonly filePath: string, private readonly now: () => Date = () => new Date()) {
    if (filePath !== ":memory:") mkdirSync(dirname(filePath), { recursive: true });
    this.db = new Database(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (filePath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS e1_workspace_expectations_v2 (
        workspace_uuid TEXT PRIMARY KEY,
        observed_mode TEXT NOT NULL,
        observed_policy_generation INTEGER NOT NULL,
        verified_policy_generation INTEGER NOT NULL,
        verified_policy_event_id TEXT,
        verified_active_epoch INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.migrateV1();
  }

  /**
   * Carries every v1 sticky workspace into v2 before any guard reads the store, so an upgrade can
   * never fail open. v1 generations/heads were unverified server observations: they become observed
   * values only, the mode is conservatively paused, and the verified floor stays 0 until native
   * protected restore or a control-plane install validates a real pin. The v1 table is preserved.
   */
  private migrateV1(): void {
    const v1 = this.db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'e1_workspace_expectations'").get();
    if (!v1) return;
    this.db.exec(`
      INSERT OR IGNORE INTO e1_workspace_expectations_v2
        (workspace_uuid, observed_mode, observed_policy_generation, verified_policy_generation,
         verified_policy_event_id, verified_active_epoch, created_at, updated_at)
      SELECT workspace_uuid, 'encrypted_paused', COALESCE(policy_generation, 0), 0, NULL, NULL, created_at, updated_at
      FROM e1_workspace_expectations
    `);
  }

  get(workspaceUuid: string): E1WorkspaceExpectation | null {
    const row = this.db.query("SELECT * FROM e1_workspace_expectations_v2 WHERE workspace_uuid = ?").get(workspaceUuid) as Row | null;
    return row ? fromRow(row) : null;
  }

  /** True once any trusted source has marked the workspace encrypted; never reverts. */
  isEncryptedExpected(workspaceUuid: string | null | undefined): boolean {
    const id = typeof workspaceUuid === "string" ? workspaceUuid.trim() : "";
    return id.length > 0 && this.get(id) !== null;
  }

  /**
   * Marks a workspace expected-encrypted before any invite network step (contract obligation 1):
   * conservatively paused with floor 0 until the keyring verifies real pins. Never downgrades.
   */
  markExpectedEncrypted(workspaceUuid: string): E1WorkspaceExpectation {
    return this.get(workspaceUuid) ?? this.upsert(this.blank(workspaceUuid, "encrypted_paused"), null);
  }

  /** Cryptographic restore floor: the highest locally verified policy generation (0 if none). */
  verifiedFloor(workspaceUuid: string): number {
    return this.get(workspaceUuid)?.verified_policy_generation ?? 0;
  }

  /**
   * Records keyring-verified policy state (control-plane install/policy or boot restore). Pins only
   * move forward; a different policy event at the pinned generation is equivocation and is refused.
   */
  markVerified(input: { workspace_uuid: string; mode: E1ExpectedMode; policy_generation: number; policy_event_id: string | null; active_epoch: number | null }): E1WorkspaceExpectation {
    if (!isEncryptedMode(input.mode)) throw new Error("Verified expectation must be an encrypted mode");
    const existing = this.get(input.workspace_uuid);
    if (existing && input.policy_generation < existing.verified_policy_generation) return existing;
    if (existing && input.policy_generation === existing.verified_policy_generation
      && existing.verified_policy_event_id && input.policy_event_id && input.policy_event_id !== existing.verified_policy_event_id) {
      throw new Error("Verified policy equivocation at the pinned generation");
    }
    return this.upsert({
      workspace_uuid: input.workspace_uuid,
      observed_mode: existing && existing.observed_policy_generation > input.policy_generation ? existing.observed_mode : input.mode,
      observed_policy_generation: Math.max(existing?.observed_policy_generation ?? 0, input.policy_generation),
      verified_policy_generation: input.policy_generation,
      verified_policy_event_id: input.policy_event_id ?? existing?.verified_policy_event_id ?? null,
      verified_active_epoch: input.active_epoch ?? existing?.verified_active_epoch ?? null,
    }, existing);
  }

  /**
   * NStack observation. Standard for a known-encrypted workspace, a generation below the verified
   * pin, or a different event at the pinned generation is a conflict. Otherwise only the observed
   * mode/generation change; verified pins are untouched.
   */
  observeServerState(workspaceUuid: string, state: E1ObservedServerState | null | undefined): E1ObservationResult {
    const existing = this.get(workspaceUuid);
    const mode = state?.mode;
    if (!isEncryptedMode(mode)) {
      if (!existing) return { status: "standard" };
      return { status: "conflict", reason: "server_reports_standard_for_encrypted_workspace", expectation: existing };
    }
    const generation = toInt(state?.policy_generation);
    if (generation === null || generation < 1) {
      const marked = existing ?? this.upsert(this.blank(workspaceUuid, mode), null);
      return { status: "conflict", reason: "server_state_missing_policy_generation", expectation: marked };
    }
    if (existing) {
      if (generation < existing.verified_policy_generation) {
        return { status: "conflict", reason: "server_policy_generation_rollback", expectation: existing };
      }
      const eventId = typeof state?.policy_event_id === "string" ? state.policy_event_id : null;
      if (generation === existing.verified_policy_generation && existing.verified_policy_event_id && eventId
        && eventId !== existing.verified_policy_event_id) {
        return { status: "conflict", reason: "server_policy_equivocation", expectation: existing };
      }
    }
    const base = existing ?? this.blank(workspaceUuid, mode);
    const expectation = this.upsert({ ...base, observed_mode: mode, observed_policy_generation: generation }, existing);
    return { status: "encrypted", expectation };
  }

  close(): void {
    this.db.close();
  }

  private blank(workspaceUuid: string, mode: E1ExpectedMode) {
    return {
      workspace_uuid: workspaceUuid, observed_mode: mode, observed_policy_generation: 0,
      verified_policy_generation: 0, verified_policy_event_id: null, verified_active_epoch: null,
    };
  }

  private upsert(value: Omit<E1WorkspaceExpectation, "created_at" | "updated_at">, existing: E1WorkspaceExpectation | null): E1WorkspaceExpectation {
    const nowIso = this.now().toISOString();
    const createdAt = existing?.created_at ?? nowIso;
    this.db.query(`
      INSERT INTO e1_workspace_expectations_v2
        (workspace_uuid, observed_mode, observed_policy_generation, verified_policy_generation,
         verified_policy_event_id, verified_active_epoch, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_uuid) DO UPDATE SET
        observed_mode = excluded.observed_mode,
        observed_policy_generation = excluded.observed_policy_generation,
        verified_policy_generation = excluded.verified_policy_generation,
        verified_policy_event_id = excluded.verified_policy_event_id,
        verified_active_epoch = excluded.verified_active_epoch,
        updated_at = excluded.updated_at
    `).run(
      value.workspace_uuid, value.observed_mode, value.observed_policy_generation, value.verified_policy_generation,
      value.verified_policy_event_id, value.verified_active_epoch, createdAt, nowIso,
    );
    if (!existing) this.firstMarkListener?.(value.workspace_uuid);
    return { ...value, created_at: createdAt, updated_at: nowIso };
  }
}
