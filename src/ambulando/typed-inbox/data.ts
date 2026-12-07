import { randomUUID } from "node:crypto";
import {
  AppDataClient,
  AppDataError,
  decimal,
  object,
  uuid,
  type JsonRecord,
} from "../../app-data/client";
import type { AmbulandoConsumerStore } from "../consumer-store";
import { sha256 } from "../message-source";
import {
  TYPED_INBOX_MANIFEST_SHA256,
  TYPED_INBOX_MANIFEST_VERSION,
  TYPED_INBOX_PRODUCER_TABLES,
  TYPED_INBOX_TABLES,
} from "./contract";

/** Server answers meaning "this workspace does not (yet) have the approved typed Inbox profile". */
const ABSENT_CODES = new Set([
  "not_installed",
  "manifest_not_active",
  "unsupported_read_profile",
  "read_profile_not_approved",
]);

export type TypedInboxAvailability =
  | { ready: true }
  | { ready: false; reason: "not_installed" | "profile_not_approved" };

/** One producer-table write. The agent can only insert or CAS-update the rows it owns. */
export interface TypedProducerOp {
  table: string;
  key: string;
  expectedRowVersion: string;
  data: JsonRecord;
  containerId?: string;
}

/**
 * Typed App Data access for the assigned agent: the generic `AppDataClient` transport (same routes and the
 * `x-nstack-app-data-manifest-version` header) pinned to the reviewed typed Inbox profile, plus durable batch writes
 * limited to the producer tables. Human tables and messages are structurally unreachable for writes.
 */
export class TypedInboxData {
  constructor(
    readonly client: AppDataClient,
    private readonly store: AmbulandoConsumerStore,
  ) {
    if (
      client.binding.manifestVersion !== TYPED_INBOX_MANIFEST_VERSION ||
      client.binding.manifestSha256 !== TYPED_INBOX_MANIFEST_SHA256
    )
      throw new AppDataError("typed_inbox_binding_invalid");
  }

  /**
   * Absent only on the server's explicit "not installed / profile not approved" answers. Authorization, transport
   * and configuration failures (401/403/503, neutral `unavailable`) are never read as "not an Inbox workspace".
   */
  async availability(): Promise<TypedInboxAvailability> {
    let capabilities: JsonRecord;
    try {
      capabilities = await this.client.request("GET", "/capabilities");
    } catch (error) {
      if (!(error instanceof AppDataError)) throw error;
      if (error.status === 404 && error.code === "not_installed")
        return { ready: false, reason: "not_installed" };
      if (error.status === 409 && ABSENT_CODES.has(error.code))
        return { ready: false, reason: "profile_not_approved" };
      throw error;
    }
    // A reported profile that is not exactly the reviewed one is a mismatch to surface, never "absent".
    if (
      capabilities.manifest_version === TYPED_INBOX_MANIFEST_VERSION &&
      capabilities.manifest_sha256 !== TYPED_INBOX_MANIFEST_SHA256
    )
      throw new AppDataError("typed_inbox_manifest_mismatch");
    if (capabilities.manifest_version !== TYPED_INBOX_MANIFEST_VERSION)
      return { ready: false, reason: "profile_not_approved" };
    await this.client.ready([...TYPED_INBOX_TABLES]);
    return { ready: true };
  }

  /** Live (non-tombstoned) rows of a table. */
  async rows(
    table: string,
    where: JsonRecord[],
    order?: JsonRecord[],
  ): Promise<JsonRecord[]> {
    return (await this.client.rows(table, where, 100, order)).filter(
      (row) => row.deleted_at == null,
    );
  }

  /**
   * Atomic producer batch. The exact bytes (including the mutation id) are retained under `intentKey` before
   * sending, so a lost reply or restart replays the same mutation and cannot double-apply or fork the payload.
   * `fingerprintInput` is the stable intent identity (never clock-derived); `prepare` runs only for a new intent.
   * `guard` runs before every send, replays included, so a fenced (stale) intent is never delivered.
   */
  async batch(
    intentKey: string,
    fingerprintInput: JsonRecord,
    prepare: () => Promise<TypedProducerOp[]>,
    guard?: () => Promise<void>,
  ): Promise<JsonRecord> {
    const binding = this.client.binding;
    await this.client.guard();
    const fingerprint = sha256(JSON.stringify(fingerprintInput));
    let saved = this.store.writeIntent(binding, intentKey);
    if (!saved) {
      const ops = await prepare();
      if (ops.length < 1 || ops.length > 100)
        throw new AppDataError("typed_inbox_batch_limit");
      for (const op of ops)
        if (!TYPED_INBOX_PRODUCER_TABLES.has(op.table))
          throw new AppDataError("typed_inbox_human_table_forbidden");
      const bytes = JSON.stringify({
        client_mutation_id: randomUUID(),
        ops: ops.map((op) => ({
          table: op.table,
          key: uuid(op.key),
          kind: decimal(op.expectedRowVersion) === "0" ? "insert" : "update",
          expected_row_version: op.expectedRowVersion,
          data: op.data,
          ...(op.containerId ? { container_id: uuid(op.containerId) } : {}),
        })),
      });
      await this.client.guard();
      this.store.saveWriteIntent(binding, intentKey, fingerprint, bytes);
      saved = this.store.writeIntent(binding, intentKey)!;
    }
    if (saved.fingerprint !== fingerprint)
      throw new AppDataError("app_write_intent_reused");
    const sent = object(JSON.parse(saved.body));
    await guard?.();
    const result = await this.client.request("POST", "/batch", sent);
    if (
      result.status !== "committed" ||
      result.client_mutation_id !== sent.client_mutation_id ||
      result.unavailable === true
    )
      throw new AppDataError("app_transaction_receipt_mismatch");
    return result;
  }
}
