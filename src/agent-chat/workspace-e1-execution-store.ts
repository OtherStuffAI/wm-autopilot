import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import type { Event } from "nostr-tools";
import {
  E1_ERROR_CODES,
  E1Error,
  assertExecutionLeaseCurrent,
  computeEffectKey,
  randomUuidV4,
  type E1ExecutionClaimRecord,
  type E1ExecutionClaimRequest,
  type E1ExecutionClaimResult,
} from "../crypto/workspace-e1.ts";

/**
 * Ciphertext-only opaque dispatch ref persisted in the durable queue.
 * NEVER stores decrypted message/task/document plaintext, prompts, or raw keys.
 */
export interface E1OpaqueDispatchRef {
  dispatch_id: string;
  workspace_uuid: string;
  family: string;
  record_uuid: string;
  revision_write_uuid: string;
  channel_uuid: string;
  thread_uuid: string;
  content_digest: string;
  m_event: Event;
  i_event: Event;
  container_b64url: string | null;
  storage_object_id: string | null;
  expires_seconds: number;
  state: "queued" | "claimed" | "completed" | "failed_expired" | "failed_authority";
  created_at: string;
  updated_at: string;
}

export type E1EffectIntentState = "pending" | "done" | "uncertain";

export type E1InstructionOutcome = "expired" | "authority_lost" | "invalid" | "unsupported" | "uncertain" | "failed";

/**
 * Durable external-effect intent (§4.4.1 step 5).
 * Stores ONLY opaque identifiers, digests, and optional frozen ciphertext request bytes
 * (for deterministic receipt reconciliation on lost ack) — NEVER plaintext!
 */
export interface E1EffectIntentRecord {
  effect_key: string;
  workspace_uuid: string;
  instruction_uuid: string;
  step_id: string;
  operation_uuid: string;
  params_digest: string;
  lease_generation: number;
  state: E1EffectIntentState;
  receipt_ref: string | null;
  supports_receipt: boolean;
  frozen_request_json: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Durable SQLite store for E1 execution claims, ciphertext-only dispatch queue,
 * persistent local `runtime_id`, and at-most-once external-effect intents/receipts.
 *
 * Security invariant: ZERO decrypted plaintext, ZERO raw prompts, ZERO epoch keys
 * are ever written to any table in this database.
 */
export class WorkspaceE1ExecutionStore {
  private readonly db: Database;

  constructor(readonly filePath: string) {
    if (filePath !== ":memory:") {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    this.db = new Database(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (filePath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS e1_runtime_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS e1_dispatch_queue (
        dispatch_id TEXT PRIMARY KEY,
        workspace_uuid TEXT NOT NULL,
        family TEXT NOT NULL,
        record_uuid TEXT NOT NULL,
        revision_write_uuid TEXT NOT NULL,
        channel_uuid TEXT NOT NULL,
        thread_uuid TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        m_event_json TEXT NOT NULL,
        i_event_json TEXT NOT NULL,
        container_b64url TEXT,
        storage_object_id TEXT,
        expires_seconds INTEGER NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(workspace_uuid, revision_write_uuid, content_digest)
      );

      CREATE TABLE IF NOT EXISTS e1_execution_claims (
        workspace_uuid TEXT NOT NULL,
        instruction_uuid TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        instruction_event_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        lease_generation INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        expires_seconds INTEGER NOT NULL,
        state TEXT NOT NULL,
        result_ref TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_uuid, instruction_uuid)
      );

      CREATE TABLE IF NOT EXISTS e1_effect_intents (
        effect_key TEXT PRIMARY KEY,
        workspace_uuid TEXT NOT NULL,
        instruction_uuid TEXT NOT NULL,
        step_id TEXT NOT NULL,
        operation_uuid TEXT NOT NULL,
        params_digest TEXT NOT NULL,
        lease_generation INTEGER NOT NULL,
        state TEXT NOT NULL,
        receipt_ref TEXT,
        supports_receipt INTEGER NOT NULL,
        frozen_request_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS e1_instruction_attempts (
        workspace_uuid TEXT NOT NULL,
        instruction_uuid TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_uuid, instruction_uuid)
      );

      CREATE TABLE IF NOT EXISTS e1_instruction_outcomes (
        workspace_uuid TEXT NOT NULL,
        instruction_uuid TEXT NOT NULL,
        outcome TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_uuid, instruction_uuid)
      );
    `);
  }

  /**
   * Terminal non-completion outcome for an instruction (expired, authority lost, invalid, unsupported,
   * uncertain). Recorded once so the min-ref poll never re-dispatches or blindly retries it.
   */
  recordInstructionOutcome(workspaceUuid: string, instructionUuid: string, outcome: E1InstructionOutcome): void {
    this.db.query(`INSERT INTO e1_instruction_outcomes (workspace_uuid, instruction_uuid, outcome, updated_at)
      VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(workspace_uuid, instruction_uuid) DO UPDATE SET outcome = excluded.outcome, updated_at = excluded.updated_at`)
      .run(workspaceUuid, instructionUuid, outcome, new Date().toISOString());
  }

  /** Counts one dispatch attempt and returns the running total (bounded retries, L1). */
  recordInstructionAttempt(workspaceUuid: string, instructionUuid: string): number {
    this.db.query(`INSERT INTO e1_instruction_attempts (workspace_uuid, instruction_uuid, attempts, updated_at)
      VALUES (?1, ?2, 1, ?3)
      ON CONFLICT(workspace_uuid, instruction_uuid) DO UPDATE SET attempts = attempts + 1, updated_at = excluded.updated_at`)
      .run(workspaceUuid, instructionUuid, new Date().toISOString());
    const row = this.db.query("SELECT attempts FROM e1_instruction_attempts WHERE workspace_uuid = ?1 AND instruction_uuid = ?2")
      .get(workspaceUuid, instructionUuid) as { attempts: number };
    return row.attempts;
  }

  /** True when a reply effect for this instruction is prepared but not receipted (lost-ack candidate). */
  hasPendingEffect(workspaceUuid: string, instructionUuid: string): boolean {
    return this.listEffectIntents(workspaceUuid, instructionUuid).some((intent) => intent.state === "pending");
  }

  getInstructionOutcome(workspaceUuid: string, instructionUuid: string): E1InstructionOutcome | null {
    const row = this.db.query("SELECT outcome FROM e1_instruction_outcomes WHERE workspace_uuid = ?1 AND instruction_uuid = ?2")
      .get(workspaceUuid, instructionUuid) as { outcome: E1InstructionOutcome } | null;
    return row?.outcome ?? null;
  }

  close(): void {
    this.db.close();
  }

  /**
   * Returns a stable persistent `runtime_id` for this local Autopilot installation.
   * Survives restarts so post-crash `resume` succeeds under §4.4.1 step 5.
   */
  getOrCreateRuntimeId(): string {
    const existing = this.db.query("SELECT value FROM e1_runtime_config WHERE key = 'runtime_id'").get() as { value: string } | null;
    if (existing?.value) return existing.value;
    const runtimeId = `ap-e1-${randomUuidV4()}`;
    const now = new Date().toISOString();
    this.db.query("INSERT OR IGNORE INTO e1_runtime_config (key, value, created_at) VALUES ('runtime_id', ?1, ?2)").run(runtimeId, now);
    const persisted = this.db.query("SELECT value FROM e1_runtime_config WHERE key = 'runtime_id'").get() as { value: string };
    return persisted.value;
  }

  enqueueOpaqueDispatch(input: {
    workspace_uuid: string;
    family: string;
    record_uuid: string;
    revision_write_uuid: string;
    channel_uuid: string;
    thread_uuid: string;
    content_digest: string;
    m_event: Event;
    i_event: Event;
    container_b64url?: string | null;
    storage_object_id?: string | null;
    expires_seconds: number;
  }): E1OpaqueDispatchRef {
    const now = new Date().toISOString();
    const dispatchId = randomUuidV4();
    this.db.query(`
      INSERT OR IGNORE INTO e1_dispatch_queue (
        dispatch_id, workspace_uuid, family, record_uuid, revision_write_uuid,
        channel_uuid, thread_uuid, content_digest, m_event_json, i_event_json,
        container_b64url, storage_object_id, expires_seconds, state, created_at, updated_at
      ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'queued',?14,?14)
    `).run(
      dispatchId,
      input.workspace_uuid,
      input.family,
      input.record_uuid,
      input.revision_write_uuid,
      input.channel_uuid,
      input.thread_uuid,
      input.content_digest,
      JSON.stringify(input.m_event),
      JSON.stringify(input.i_event),
      input.container_b64url ?? null,
      input.storage_object_id ?? null,
      input.expires_seconds,
      now,
    );
    const row = this.db.query(`
      SELECT * FROM e1_dispatch_queue
      WHERE workspace_uuid = ?1 AND revision_write_uuid = ?2 AND content_digest = ?3
    `).get(input.workspace_uuid, input.revision_write_uuid, input.content_digest) as Record<string, unknown>;
    return this.mapDispatchRow(row);
  }

  updateDispatchState(dispatchId: string, state: E1OpaqueDispatchRef["state"]): void {
    this.db.query("UPDATE e1_dispatch_queue SET state = ?2, updated_at = ?3 WHERE dispatch_id = ?1")
      .run(dispatchId, state, new Date().toISOString());
  }

  listPendingDispatches(workspaceUuid?: string): E1OpaqueDispatchRef[] {
    const rows = workspaceUuid
      ? (this.db.query("SELECT * FROM e1_dispatch_queue WHERE workspace_uuid = ?1 AND state IN ('queued','claimed') ORDER BY created_at ASC").all(workspaceUuid) as Record<string, unknown>[])
      : (this.db.query("SELECT * FROM e1_dispatch_queue WHERE state IN ('queued','claimed') ORDER BY created_at ASC").all() as Record<string, unknown>[]);
    return rows.map((row) => this.mapDispatchRow(row));
  }

  /**
   * Normative §4.4.1 step 5 durable claim state machine.
   * Atomically returns one of: `claimed`, `resume`, `completed`, `conflict`, `expired`.
   */
  claimExecution(req: E1ExecutionClaimRequest): E1ExecutionClaimResult {
    return this.db.transaction((): E1ExecutionClaimResult => {
      const existing = this.db.query(`
        SELECT * FROM e1_execution_claims
        WHERE workspace_uuid = ?1 AND instruction_uuid = ?2
      `).get(req.workspace_uuid, req.instruction_uuid) as Record<string, unknown> | null;

      const nowIso = new Date(req.now_seconds * 1000).toISOString();

      if (!existing) {
        const executionId = randomUuidV4();
        this.db.query(`
          INSERT INTO e1_execution_claims (
            workspace_uuid, instruction_uuid, execution_id, instruction_event_id,
            runtime_id, lease_generation, started_at, expires_seconds, state, result_ref, updated_at
          ) VALUES (?1,?2,?3,?4,?5,1,?6,?7,'claimed',NULL,?8)
        `).run(
          req.workspace_uuid,
          req.instruction_uuid,
          executionId,
          req.instruction_event_id,
          req.runtime_id,
          req.now_seconds,
          req.expires_seconds,
          nowIso,
        );
        const record: E1ExecutionClaimRecord = {
          execution_id: executionId,
          workspace_uuid: req.workspace_uuid,
          instruction_uuid: req.instruction_uuid,
          instruction_event_id: req.instruction_event_id,
          runtime_id: req.runtime_id,
          lease_generation: 1,
          started_at: req.now_seconds,
          state: "claimed",
        };
        return { disposition: "claimed", record };
      }

      const existingEventId = String(existing.instruction_event_id);
      if (existingEventId !== req.instruction_event_id) {
        return { disposition: "conflict" };
      }

      const existingState = String(existing.state);
      if (existingState === "completed") {
        const resultRef = typeof existing.result_ref === "string" ? existing.result_ref : "";
        if (!resultRef) return { disposition: "conflict" };
        return {
          disposition: "completed",
          record: this.mapClaimRow(existing),
        };
      }

      const existingExpires = Number(existing.expires_seconds);
      if (existingState === "failed_expired" || req.now_seconds > existingExpires) {
        this.db.query(`
          UPDATE e1_execution_claims
          SET state = 'failed_expired', updated_at = ?3
          WHERE workspace_uuid = ?1 AND instruction_uuid = ?2 AND state = 'claimed'
        `).run(req.workspace_uuid, req.instruction_uuid, nowIso);
        return { disposition: "expired" };
      }

      const existingRuntime = String(existing.runtime_id);
      if (existingRuntime !== req.runtime_id) {
        return { disposition: "conflict" };
      }

      // Same runtime_id, same instruction_event_id, within TTL -> resume & advance fencing lease_generation
      const nextGeneration = Number(existing.lease_generation) + 1;
      this.db.query(`
        UPDATE e1_execution_claims
        SET lease_generation = ?3, updated_at = ?4
        WHERE workspace_uuid = ?1 AND instruction_uuid = ?2 AND state = 'claimed'
      `).run(req.workspace_uuid, req.instruction_uuid, nextGeneration, nowIso);
      const updated = this.db.query(`
        SELECT * FROM e1_execution_claims
        WHERE workspace_uuid = ?1 AND instruction_uuid = ?2
      `).get(req.workspace_uuid, req.instruction_uuid) as Record<string, unknown>;
      return {
        disposition: "resume",
        record: this.mapClaimRow(updated),
      };
    }).immediate();
  }

  getClaim(workspaceUuid: string, instructionUuid: string): (E1ExecutionClaimRecord & { expires_seconds: number }) | null {
    const row = this.db.query(`
      SELECT * FROM e1_execution_claims
      WHERE workspace_uuid = ?1 AND instruction_uuid = ?2
    `).get(workspaceUuid, instructionUuid) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      ...this.mapClaimRow(row),
      expires_seconds: Number(row.expires_seconds),
    };
  }

  /** Read-only post-TTL result recovery lookup (distinct from execution verification). */
  getCompletedResult(workspaceUuid: string, instructionUuid: string): {
    execution_id: string;
    instruction_event_id: string;
    result_ref: string;
    lease_generation: number;
  } | null {
    const row = this.db.query(`
      SELECT execution_id, instruction_event_id, result_ref, lease_generation
      FROM e1_execution_claims
      WHERE workspace_uuid = ?1 AND instruction_uuid = ?2 AND state = 'completed' AND result_ref IS NOT NULL
    `).get(workspaceUuid, instructionUuid) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      execution_id: String(row.execution_id),
      instruction_event_id: String(row.instruction_event_id),
      result_ref: String(row.result_ref),
      lease_generation: Number(row.lease_generation),
    };
  }

  assertLeaseCurrent(workspaceUuid: string, instructionUuid: string, heldLeaseGeneration: number): void {
    const current = this.getClaim(workspaceUuid, instructionUuid);
    if (!current || current.state !== "claimed") {
      throw new E1Error(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, "Execution claim is no longer active", 409);
    }
    assertExecutionLeaseCurrent({
      heldLeaseGeneration,
      persistedLeaseGeneration: current.lease_generation,
    });
  }

  completeClaim(input: {
    workspace_uuid: string;
    instruction_uuid: string;
    held_lease_generation: number;
    result_ref: string;
  }): E1ExecutionClaimRecord {
    if (!input.result_ref.trim()) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "result_ref is required to complete claim", 422);
    }
    return this.db.transaction((): E1ExecutionClaimRecord => {
      this.assertLeaseCurrent(input.workspace_uuid, input.instruction_uuid, input.held_lease_generation);
      const nowIso = new Date().toISOString();
      this.db.query(`
        UPDATE e1_execution_claims
        SET state = 'completed', result_ref = ?4, updated_at = ?5
        WHERE workspace_uuid = ?1 AND instruction_uuid = ?2 AND lease_generation = ?3 AND state = 'claimed'
      `).run(
        input.workspace_uuid,
        input.instruction_uuid,
        input.held_lease_generation,
        input.result_ref.trim(),
        nowIso,
      );
      const updated = this.db.query(`
        SELECT * FROM e1_execution_claims
        WHERE workspace_uuid = ?1 AND instruction_uuid = ?2
      `).get(input.workspace_uuid, input.instruction_uuid) as Record<string, unknown>;
      return this.mapClaimRow(updated);
    }).immediate();
  }

  /**
   * Persists or loads an external-effect intent before executing the side effect.
   * Allocates `operation_uuid` once per deterministic `effect_key`; never duplicates on resume.
   */
  async prepareEffectIntent(input: {
    workspace_uuid: string;
    instruction_uuid: string;
    step_id: string;
    params_digest: string;
    held_lease_generation: number;
    supports_receipt: boolean;
    operation_uuid?: string;
    frozen_request_json?: string | null;
  }): Promise<E1EffectIntentRecord> {
    const effectKey = await computeEffectKey(input.workspace_uuid, input.instruction_uuid, input.step_id);
    return this.db.transaction((): E1EffectIntentRecord => {
      this.assertLeaseCurrent(input.workspace_uuid, input.instruction_uuid, input.held_lease_generation);
      const existing = this.db.query("SELECT * FROM e1_effect_intents WHERE effect_key = ?1").get(effectKey) as Record<string, unknown> | null;
      if (existing) {
        // Update lease_generation for resumed pending intents without changing operation_uuid or frozen bytes
        if (existing.state === "pending" && Number(existing.lease_generation) < input.held_lease_generation) {
          this.db.query(`
            UPDATE e1_effect_intents
            SET lease_generation = ?2, updated_at = ?3
            WHERE effect_key = ?1 AND state = 'pending'
          `).run(effectKey, input.held_lease_generation, new Date().toISOString());
        }
        const refreshed = this.db.query("SELECT * FROM e1_effect_intents WHERE effect_key = ?1").get(effectKey) as Record<string, unknown>;
        return this.mapEffectRow(refreshed);
      }

      const nowIso = new Date().toISOString();
      const operationUuid = input.operation_uuid ?? randomUuidV4();
      this.db.query(`
        INSERT INTO e1_effect_intents (
          effect_key, workspace_uuid, instruction_uuid, step_id, operation_uuid,
          params_digest, lease_generation, state, receipt_ref, supports_receipt,
          frozen_request_json, created_at, updated_at
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,'pending',NULL,?8,?9,?10,?10)
      `).run(
        effectKey,
        input.workspace_uuid,
        input.instruction_uuid,
        input.step_id,
        operationUuid,
        input.params_digest,
        input.held_lease_generation,
        input.supports_receipt ? 1 : 0,
        input.frozen_request_json ?? null,
        nowIso,
      );
      const inserted = this.db.query("SELECT * FROM e1_effect_intents WHERE effect_key = ?1").get(effectKey) as Record<string, unknown>;
      return this.mapEffectRow(inserted);
    }).immediate();
  }

  getEffectIntent(effectKey: string): E1EffectIntentRecord | null {
    const row = this.db.query("SELECT * FROM e1_effect_intents WHERE effect_key = ?1").get(effectKey) as Record<string, unknown> | null;
    return row ? this.mapEffectRow(row) : null;
  }

  listEffectIntents(workspaceUuid: string, instructionUuid: string): E1EffectIntentRecord[] {
    const rows = this.db.query(`
      SELECT * FROM e1_effect_intents
      WHERE workspace_uuid = ?1 AND instruction_uuid = ?2
      ORDER BY created_at ASC
    `).all(workspaceUuid, instructionUuid) as Record<string, unknown>[];
    return rows.map((row) => this.mapEffectRow(row));
  }

  markEffectDone(input: {
    effect_key: string;
    workspace_uuid: string;
    instruction_uuid: string;
    held_lease_generation: number;
    receipt_ref: string;
  }): E1EffectIntentRecord {
    return this.db.transaction((): E1EffectIntentRecord => {
      this.assertLeaseCurrent(input.workspace_uuid, input.instruction_uuid, input.held_lease_generation);
      this.db.query(`
        UPDATE e1_effect_intents
        SET state = 'done', receipt_ref = ?2, updated_at = ?3
        WHERE effect_key = ?1
      `).run(input.effect_key, input.receipt_ref, new Date().toISOString());
      const row = this.db.query("SELECT * FROM e1_effect_intents WHERE effect_key = ?1").get(input.effect_key) as Record<string, unknown>;
      return this.mapEffectRow(row);
    }).immediate();
  }

  markEffectUncertain(input: {
    effect_key: string;
    workspace_uuid: string;
    instruction_uuid: string;
    held_lease_generation: number;
  }): E1EffectIntentRecord {
    return this.db.transaction((): E1EffectIntentRecord => {
      this.assertLeaseCurrent(input.workspace_uuid, input.instruction_uuid, input.held_lease_generation);
      this.db.query(`
        UPDATE e1_effect_intents
        SET state = 'uncertain', updated_at = ?2
        WHERE effect_key = ?1 AND state = 'pending'
      `).run(input.effect_key, new Date().toISOString());
      const row = this.db.query("SELECT * FROM e1_effect_intents WHERE effect_key = ?1").get(input.effect_key) as Record<string, unknown>;
      return this.mapEffectRow(row);
    }).immediate();
  }

  private mapDispatchRow(row: Record<string, unknown>): E1OpaqueDispatchRef {
    return {
      dispatch_id: String(row.dispatch_id),
      workspace_uuid: String(row.workspace_uuid),
      family: String(row.family),
      record_uuid: String(row.record_uuid),
      revision_write_uuid: String(row.revision_write_uuid),
      channel_uuid: String(row.channel_uuid),
      thread_uuid: String(row.thread_uuid),
      content_digest: String(row.content_digest),
      m_event: JSON.parse(String(row.m_event_json)) as Event,
      i_event: JSON.parse(String(row.i_event_json)) as Event,
      container_b64url: typeof row.container_b64url === "string" ? row.container_b64url : null,
      storage_object_id: typeof row.storage_object_id === "string" ? row.storage_object_id : null,
      expires_seconds: Number(row.expires_seconds),
      state: String(row.state) as E1OpaqueDispatchRef["state"],
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  private mapClaimRow(row: Record<string, unknown>): E1ExecutionClaimRecord {
    return {
      execution_id: String(row.execution_id),
      workspace_uuid: String(row.workspace_uuid),
      instruction_uuid: String(row.instruction_uuid),
      instruction_event_id: String(row.instruction_event_id),
      runtime_id: String(row.runtime_id),
      lease_generation: Number(row.lease_generation),
      started_at: Number(row.started_at),
      state: String(row.state) === "completed" ? "completed" : "claimed",
      ...(typeof row.result_ref === "string" && row.result_ref ? { result_ref: row.result_ref } : {}),
    };
  }

  private mapEffectRow(row: Record<string, unknown>): E1EffectIntentRecord {
    return {
      effect_key: String(row.effect_key),
      workspace_uuid: String(row.workspace_uuid),
      instruction_uuid: String(row.instruction_uuid),
      step_id: String(row.step_id),
      operation_uuid: String(row.operation_uuid),
      params_digest: String(row.params_digest),
      lease_generation: Number(row.lease_generation),
      state: String(row.state) as E1EffectIntentState,
      receipt_ref: typeof row.receipt_ref === "string" ? row.receipt_ref : null,
      supports_receipt: Number(row.supports_receipt) === 1,
      frozen_request_json: typeof row.frozen_request_json === "string" ? row.frozen_request_json : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }
}
