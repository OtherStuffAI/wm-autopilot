import { nip19 } from "nostr-tools";
import {
  validateAppDataBinding,
  type AppDataBinding,
} from "../signing/app-data-binding";

export type JsonRecord = Record<string, unknown>;
export interface AppRuntimeBinding extends AppDataBinding {
  profile: "fresh_app";
  connectionId: string;
  channelId?: string;
  serviceNpub: string;
  signerNpub: string;
  manifestVersion: string;
  manifestSha256: string;
}
export interface AppDataSigner {
  botNpub: string;
  signNip98(input: {
    url: string;
    method: string;
    body?: unknown;
  }): Promise<string>;
}
export class AppDataError extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
  ) {
    super(code);
  }
}
export function object(value: unknown): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AppDataError("malformed_app_data");
  return value as JsonRecord;
}
export function decimal(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > 9223372036854775806n
  )
    throw new AppDataError("invalid_app_revision");
  return value;
}
export function uuid(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
  )
    throw new AppDataError("invalid_app_uuid");
  return value;
}
export function npub(value: unknown): string {
  if (typeof value !== "string") throw new AppDataError("invalid_app_identity");
  try {
    const decoded = nip19.decode(value);
    if (decoded.type === "npub" && nip19.npubEncode(decoded.data) === value)
      return value;
  } catch {}
  throw new AppDataError("invalid_app_identity");
}
export function bindingKey(binding: AppRuntimeBinding): string {
  return JSON.stringify([
    binding.profile,
    binding.connectionId,
    binding.origin,
    binding.serviceNpub,
    binding.signerNpub,
    binding.workspaceId,
    binding.appNpub,
    binding.manifestVersion,
    binding.manifestSha256,
    binding.channelId ?? null,
  ]);
}

/** The only paths beneath an App Data namespace a data client or agent adapter may call; never approval, manifest or install routes. */
export function isAppDataSuffix(suffix: string): boolean {
  return /^(?:\/capabilities|\/resources\/(?:graph|transaction|[a-f0-9-]{36}\/grants)|\/sync|\/batch|\/tables\/[a-z][a-z0-9_]{0,62}\/(?:query|rows\/[a-zA-Z0-9_-]{1,128}(?:\/objects(?:\/[a-f0-9-]{36})?|\/history\?after_version=[0-9]{1,19}&limit=100|\/edit-sessions(?:\/acquire|\/[a-f0-9-]{36}\/(?:renew|release))?)?))$/.test(suffix);
}

/** Generic fresh-only transport. No install, legacy probing, raw keys, redirects or inferred namespace. */
export class AppDataClient {
  readonly binding: Readonly<AppRuntimeBinding>;
  private readonly key: string;
  constructor(
    binding: AppRuntimeBinding,
    private readonly signer: AppDataSigner,
    private readonly currentBinding: () =>
      | AppRuntimeBinding
      | null
      | Promise<AppRuntimeBinding | null>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    validateAppDataBinding(binding);
    uuid(binding.connectionId);
    if (binding.channelId) uuid(binding.channelId);
    npub(binding.serviceNpub);
    npub(binding.signerNpub);
    if (
      binding.profile !== "fresh_app" ||
      decimal(binding.manifestVersion) === "0" ||
      !/^[a-f0-9]{64}$/.test(binding.manifestSha256) ||
      signer.botNpub !== binding.signerNpub
    )
      throw new AppDataError("invalid_app_binding");
    this.binding = Object.freeze({ ...binding });
    this.key = bindingKey(binding);
  }
  async guard(): Promise<void> {
    const current = await this.currentBinding();
    if (
      !current ||
      bindingKey(current) !== this.key ||
      this.signer.botNpub !== this.binding.signerNpub
    )
      throw new AppDataError("app_binding_changed");
  }
  async request(
    method: string,
    suffix: string,
    body?: JsonRecord,
  ): Promise<JsonRecord> {
    return this.exchange(method, suffix, body, false);
  }
  async authority(): Promise<JsonRecord[]> {
    const value = await this.exchange("GET", "/authority", undefined, true);
    if (
      value.workspace_id !== this.binding.workspaceId ||
      !Array.isArray(value.members)
    )
      throw new AppDataError("authority_binding_mismatch");
    const members = value.members.map(object);
    if (
      new Set(members.map((member) => uuid(member.actor_id))).size !==
        members.length ||
      new Set(members.map((member) => npub(member.npub))).size !==
        members.length ||
      members.filter((member) => member.npub === this.binding.signerNpub)
        .length !== 1
    )
      throw new AppDataError("authority_binding_mismatch");
    return members;
  }
  private async exchange(
    method: string,
    suffix: string,
    body: JsonRecord | undefined,
    core: boolean,
  ): Promise<JsonRecord> {
    // Never expose approval, manifest mutation or arbitrary signing through this data client.
    if (
      !(core && method === "GET" && suffix === "/authority") &&
      (!isAppDataSuffix(suffix) ||
        !["GET", "POST", "PATCH", "DELETE"].includes(method))
    )
      throw new AppDataError("invalid_app_request");
    await this.guard();
    const url = `${this.binding.origin}/api/v5/workspaces/${this.binding.workspaceId}${core ? "" : `/apps/${this.binding.appNpub}`}${suffix}`;
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const authorization = await this.signer.signNip98({
      url,
      method,
      body: bytes,
    });
    await this.guard();
    const response = await this.fetchImpl(url, {
      method,
      redirect: "error",
      headers: {
        authorization,
        "content-type": "application/json",
        "x-nstack-app-data-manifest-version": this.binding.manifestVersion,
      },
      body: bytes,
      signal: AbortSignal.timeout(30_000),
    });
    await this.guard();
    const reader = response.body?.getReader();
    if (!reader) throw new AppDataError("empty_app_response");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 8_388_608) throw new AppDataError("app_response_limit");
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel();
    }
    let result: JsonRecord;
    try {
      result = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      throw new AppDataError("malformed_app_response", response.status);
    }
    await this.guard();
    if (!response.ok)
      throw new AppDataError(
        typeof result.code === "string" &&
          /^[a-zA-Z0-9_.-]{1,160}$/.test(result.code)
          ? result.code
          : "app_request_refused",
        response.status,
      );
    return result;
  }
  async ready(
    requiredTables: string[],
    requiredFeatures: string[] = [],
  ): Promise<void> {
    const value = await this.request("GET", "/capabilities");
    if (
      value.contract !== "app-data-v5" ||
      value.manifest_version !== this.binding.manifestVersion ||
      value.manifest_sha256 !== this.binding.manifestSha256
    )
      throw new AppDataError("app_schema_approval_required");
    const tables = value.tables;
    if (
      value.ready !== true ||
      !Array.isArray(tables) ||
      !Array.isArray(value.features) ||
      requiredFeatures.some(
        (feature) => !(value.features as unknown[]).includes(feature),
      )
    )
      throw new AppDataError("app_capability_unavailable");
    for (const name of requiredTables) {
      const matches = tables.map(object).filter((table) => table.name === name);
      if (
        matches.length !== 1 ||
        object(matches[0]!.binding).verified !== true ||
        object(matches[0]!.binding).state !== "active"
      )
        throw new AppDataError("app_table_binding_unready");
    }
  }
  validateRow(value: unknown, id?: string): JsonRecord {
    const row = object(value);
    if (
      row.workspace_id !== this.binding.workspaceId ||
      (id !== undefined && row.id !== id) ||
      decimal(row.row_version) === "0"
    )
      throw new AppDataError("app_row_binding_mismatch");
    return row;
  }
  async row(table: string, id: string): Promise<JsonRecord> {
    return this.validateRow(
      (await this.request("GET", `/tables/${table}/rows/${id}`)).row,
      id,
    );
  }
  async rows(
    table: string,
    where: JsonRecord[] = [],
    maxPages = 100,
    order: JsonRecord[] = [{ column: "id", direction: "asc" }],
  ): Promise<JsonRecord[]> {
    const rows: JsonRecord[] = [];
    let after: string | null = null;
    const cursors = new Set<string>();
    const ids = new Set<string>();
    for (let page = 0; page < maxPages; page++) {
      const result = await this.request("POST", `/tables/${table}/query`, {
        where,
        order,
        limit: 200,
        after,
      });
      if (
        !Array.isArray(result.rows) ||
        result.rows.length > 200 ||
        typeof result.has_more !== "boolean"
      )
        throw new AppDataError("malformed_app_page");
      for (const value of result.rows) {
        const row = this.validateRow(value);
        if (typeof row.id !== "string" || ids.has(row.id))
          throw new AppDataError("duplicate_app_row");
        ids.add(row.id);
        rows.push(row);
      }
      if (!result.has_more) {
        if (result.after != null)
          throw new AppDataError("unexpected_app_cursor");
        return rows;
      }
      if (
        typeof result.after !== "string" ||
        !result.after ||
        cursors.has(result.after)
      )
        throw new AppDataError("invalid_app_cursor");
      after = result.after;
      cursors.add(after);
    }
    throw new AppDataError("app_page_limit");
  }
}
