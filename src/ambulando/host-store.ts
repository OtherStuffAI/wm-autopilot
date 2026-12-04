import { Database } from "bun:sqlite";
import { validateAppDataBinding } from "../signing/app-data-binding";
import {
  AppDataError,
  bindingKey,
  uuid,
  npub,
  decimal,
  type AppRuntimeBinding,
} from "../app-data/client";

export const FRESH_APP_SUBSCRIPTION = "ambulando:fresh_app:v1:";
export function freshSubscriptionNamespace(channelId: string): string {
  return FRESH_APP_SUBSCRIPTION + uuid(channelId);
}
export function isFreshAppSubscription(record: {
  sourceAppSchemaNamespace?: string | null;
}): boolean {
  return /^ambulando:fresh_app:v1:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(
    record.sourceAppSchemaNamespace ?? "",
  );
}
export interface AppConsumerConfiguration {
  subscriptionId: string;
  ownerNpub: string;
  profileId: string;
  rosterId: string;
  binding: AppRuntimeBinding;
  enabled: boolean;
  pollIntervalMs: number;
  callsPerMinute: number;
}
/** Settings for an existing managed workspace subscription, never a second agent/backend catalogue. */
export class AppConsumerConfigurationStore {
  private readonly db: Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS app_consumer_approvals(owner_npub TEXT NOT NULL,plan_sha256 TEXT NOT NULL,PRIMARY KEY(owner_npub,plan_sha256));
    CREATE TABLE IF NOT EXISTS app_consumer_configurations(subscription_id TEXT PRIMARY KEY,configuration_json TEXT NOT NULL,updated_at TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS app_consumer_operations(operation_id TEXT PRIMARY KEY,subscription_id TEXT NOT NULL,payload TEXT NOT NULL);`);
    const columns = this.db
      .query("PRAGMA table_info(app_consumer_configurations)")
      .all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "revision"))
      this.db.exec(
        "ALTER TABLE app_consumer_configurations ADD COLUMN revision INTEGER NOT NULL DEFAULT 1",
      );
  }
  approved(owner: string, hash: string): boolean {
    return Boolean(
      this.db
        .query(
          "SELECT 1 FROM app_consumer_approvals WHERE owner_npub=? AND plan_sha256=?",
        )
        .get(owner, hash),
    );
  }
  recordApproval(owner: string, hash: string): void {
    this.db
      .query("INSERT OR IGNORE INTO app_consumer_approvals VALUES(?,?)")
      .run(owner, hash);
  }
  close(): void {
    this.db.close();
  }
  get(subscriptionId: string): AppConsumerConfiguration | null {
    const row = this.db
      .query(
        "SELECT configuration_json FROM app_consumer_configurations WHERE subscription_id=?",
      )
      .get(subscriptionId) as { configuration_json: string } | null;
    return row
      ? validateConfiguration(JSON.parse(row.configuration_json))
      : null;
  }
  list(): AppConsumerConfiguration[] {
    return (
      this.db
        .query("SELECT configuration_json FROM app_consumer_configurations")
        .all() as Array<{ configuration_json: string }>
    ).map((row) => validateConfiguration(JSON.parse(row.configuration_json)));
  }
  revision(id: string): number {
    return (
      (
        this.db
          .query(
            "SELECT revision FROM app_consumer_configurations WHERE subscription_id=?",
          )
          .get(id) as { revision: number } | null
      )?.revision ?? 0
    );
  }
  replay(id: string, operationId: string, payload: string): boolean {
    uuid(operationId);
    const row = this.db
      .query(
        "SELECT subscription_id,payload FROM app_consumer_operations WHERE operation_id=?",
      )
      .get(operationId) as { subscription_id: string; payload: string } | null;
    if (row && (row.subscription_id !== id || row.payload !== payload))
      throw new AppDataError("consumer_operation_conflict");
    return Boolean(row);
  }
  saveCas(
    value: AppConsumerConfiguration,
    expectedRevision: number,
    operationId: string,
    payload: string,
  ): boolean {
    return this.db.transaction(() => {
      if (this.replay(value.subscriptionId, operationId, payload)) return false;
      if (
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 0 ||
        this.revision(value.subscriptionId) !== expectedRevision
      )
        throw new AppDataError("consumer_revision_conflict");
      this.save(value);
      this.db
        .query("INSERT INTO app_consumer_operations VALUES(?,?,?)")
        .run(operationId, value.subscriptionId, payload);
      return true;
    })();
  }
  save(value: AppConsumerConfiguration): void {
    validateConfiguration(value);
    this.db
      .query(
        "INSERT INTO app_consumer_configurations(subscription_id,configuration_json,updated_at) VALUES(?,?,?) ON CONFLICT(subscription_id) DO UPDATE SET configuration_json=excluded.configuration_json,updated_at=excluded.updated_at,revision=app_consumer_configurations.revision+1",
      )
      .run(
        value.subscriptionId,
        JSON.stringify(value),
        new Date().toISOString(),
      );
  }
}
export function validateConfiguration(
  value: AppConsumerConfiguration,
): AppConsumerConfiguration {
  const fields = [
    "subscriptionId",
    "ownerNpub",
    "profileId",
    "rosterId",
    "binding",
    "enabled",
    "pollIntervalMs",
    "callsPerMinute",
  ];
  if (
    Object.keys(value).some((key) => !fields.includes(key)) ||
    Object.keys(value.binding).some(
      (key) =>
        ![
          "profile",
          "connectionId",
          "channelId",
          "origin",
          "serviceNpub",
          "signerNpub",
          "workspaceId",
          "appNpub",
          "manifestVersion",
          "manifestSha256",
        ].includes(key),
    )
  )
    throw new AppDataError("consumer_configuration_unknown_field");
  validateAppDataBinding(value.binding);
  npub(value.ownerNpub);
  npub(value.binding.serviceNpub);
  npub(value.binding.signerNpub);
  decimal(value.binding.manifestVersion);
  if (!/^[a-f0-9]{64}$/.test(value.binding.manifestSha256))
    throw new AppDataError("consumer_configuration_invalid");
  uuid(value.subscriptionId);
  uuid(value.rosterId);
  uuid(value.binding.channelId);
  uuid(value.binding.connectionId);
  if (
    value.binding.profile !== "fresh_app" ||
    !value.profileId ||
    !value.ownerNpub ||
    typeof value.enabled !== "boolean" ||
    !Number.isInteger(value.pollIntervalMs) ||
    value.pollIntervalMs < 15_000 ||
    value.pollIntervalMs > 300_000 ||
    !Number.isInteger(value.callsPerMinute) ||
    value.callsPerMinute < 1 ||
    value.callsPerMinute > 600
  )
    throw new AppDataError("consumer_configuration_invalid");
  return value;
}
export function configurationKey(value: AppConsumerConfiguration): string {
  return JSON.stringify([
    value.subscriptionId,
    value.ownerNpub,
    value.profileId,
    value.rosterId,
    bindingKey(value.binding),
    value.pollIntervalMs,
    value.callsPerMinute,
  ]);
}
