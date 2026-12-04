import { createHash } from "node:crypto";
import {
  AppDataError,
  object,
  uuid,
  type AppDataSigner,
  type AppRuntimeBinding,
  type JsonRecord,
} from "./client";

export function byteHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
export async function boundedBytes(
  response: Response,
  limit = 8_388_608,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new AppDataError("empty_object_response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new AppDataError("object_response_limit");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  return new Uint8Array(Buffer.concat(chunks));
}
/** Byte-exact private upload/download transport bound to the same current approved app namespace. */
export class AppDataObjects {
  constructor(
    private readonly binding: AppRuntimeBinding,
    private readonly signer: AppDataSigner,
    private readonly guard: () => Promise<void>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  async exchange(
    method: "GET" | "PUT",
    table: string,
    key: string,
    objectId: string,
    bytes?: Uint8Array,
  ): Promise<Uint8Array> {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(table))
      throw new AppDataError("object_table_invalid");
    uuid(key);
    uuid(objectId);
    if (
      this.signer.botNpub !== this.binding.signerNpub ||
      (method === "PUT" &&
        (!bytes || bytes.length < 1 || bytes.length > 8_388_608))
    )
      throw new AppDataError("object_request_invalid");
    await this.guard();
    const url = `${this.binding.origin}/api/v5/workspaces/${this.binding.workspaceId}/apps/${this.binding.appNpub}/tables/${table}/rows/${key}/objects/${objectId}`;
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
        "content-type": "application/octet-stream",
        accept: "application/octet-stream",
        "x-nstack-app-data-manifest-version": this.binding.manifestVersion,
      },
      body: bytes ? new Uint8Array(bytes) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const body = await boundedBytes(response);
    await this.guard();
    if (!response.ok) {
      let code = "object_request_refused";
      try {
        const value = object(JSON.parse(Buffer.from(body).toString("utf8")));
        if (
          typeof value.code === "string" &&
          /^[a-z_.-]{1,100}$/.test(value.code)
        )
          code = value.code;
      } catch {}
      throw new AppDataError(code, response.status);
    }
    return body;
  }
  async read(
    table: string,
    key: string,
    objectId: string,
    hash: string,
    size: string,
  ): Promise<Uint8Array> {
    const bytes = await this.exchange("GET", table, key, objectId);
    if (bytes.byteLength !== Number(size) || byteHash(bytes) !== hash)
      throw new AppDataError("object_integrity_mismatch");
    return bytes;
  }
  async upload(
    table: string,
    key: string,
    prepared: JsonRecord,
    bytes: Uint8Array,
  ): Promise<JsonRecord> {
    const value = object(
      JSON.parse(
        Buffer.from(
          await this.exchange(
            "PUT",
            table,
            key,
            uuid(prepared.object_id),
            bytes,
          ),
        ).toString("utf8"),
      ),
    );
    if (
      value.object_id !== prepared.object_id ||
      value.logical_table !== table ||
      value.row_key !== key ||
      value.sha256_hex !== byteHash(bytes) ||
      Number(value.size_bytes) !== bytes.length ||
      typeof value.completed_at !== "string"
    )
      throw new AppDataError("object_completion_mismatch");
    return value;
  }
}
