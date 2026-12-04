import {
  AppDataError,
  decimal,
  object,
  uuid,
  type JsonRecord,
} from "../app-data/client";
import { AppDataObjects, byteHash } from "../app-data/objects";
import { AmbulandoWriter, rowOperation } from "./writer";
import { nameUuid } from "./stable-id";

export const GOAL_FILE_MIME = "application/vnd.ambulando.goal+json";
/** Canonical Files and immutable versions, private staging and atomic publication; no relational Goal fallback. */
export class AmbulandoFileTools {
  constructor(
    private readonly writer: AmbulandoWriter,
    private readonly objects: AppDataObjects,
    private readonly authorize: (channel?: string) => Promise<void>,
  ) {}
  async read(
    id: string,
    versionId?: string,
  ): Promise<{ file: JsonRecord; version: JsonRecord; bytes: Uint8Array }> {
    await this.authorize();
    const client = this.writer.client;
    const file = await client.row("files", uuid(id));
    await this.authorize(String(file.container_id));
    if (file.deleted_at != null || file.content_state !== "ready")
      throw new AppDataError("file_content_unavailable");
    const version = await client.row(
      "file_versions",
      uuid(versionId ?? file.current_version_id),
    );
    if (
      version.file_id !== file.id ||
      version.container_id !== file.container_id
    )
      throw new AppDataError("file_version_binding_mismatch");
    const bytes = await this.objects.read(
      "file_versions",
      String(version.id),
      uuid(version.storage_object_id),
      String(version.sha256_hex),
      decimal(version.size_bytes),
    );
    await this.authorize(String(file.container_id));
    return { file, version, bytes };
  }
  async save(input: {
    id?: string;
    key: string;
    channelId: string;
    name: string;
    mime: string;
    bytes: Uint8Array;
    metadata: JsonRecord;
    baseVersionId?: string;
  }): Promise<JsonRecord> {
    await this.authorize(input.channelId);
    const client = this.writer.client;
    const b = client.binding;
    if (
      !input.name ||
      input.name.length > 128 ||
      input.bytes.length < 1 ||
      input.bytes.length > 8_388_608
    )
      throw new AppDataError("file_identity_invalid");
    const id = input.id
      ? uuid(input.id)
      : nameUuid(
          `ambulando:autopilot:file:${b.workspaceId}:${b.appNpub}:${b.signerNpub}:${input.key}`,
        );
    const mutation = nameUuid(
      `ambulando:autopilot:file-save:${b.workspaceId}:${id}:${input.key}`,
    );
    const uploadId = nameUuid(`ambulando:autopilot:file-upload:${mutation}`),
      versionId = nameUuid(`ambulando:autopilot:file-version:${mutation}`);
    const hash = byteHash(input.bytes),
      identity = {
        content_type: input.mime,
        sha256_hex: hash,
        size_bytes: String(input.bytes.length),
      };
    if (!input.id)
      await this.writer.transaction(
        `file-create:${input.key}`,
        { id, name: input.name, mime: input.mime, metadata: input.metadata },
        async () => [
          rowOperation(
            "files",
            id,
            {
              display_name: input.name,
              content_type: input.mime,
              sha256_hex: "",
              size_bytes: "0",
              content_state: "uploading",
              metadata_json: JSON.stringify(input.metadata),
            },
            input.channelId,
          ),
        ],
      );
    const head = await client.row("files", id);
    await this.authorize(String(head.container_id));
    if (
      head.container_id !== input.channelId ||
      (input.id &&
        !this.writer.hasIntent(`file-publish:${input.key}`) &&
        head.current_version_id !== input.baseVersionId)
    )
      throw new AppDataError("file_base_version_conflict", 409);
    await this.writer.transaction(
      `file-private:${input.key}`,
      { id, identity },
      async () => [
        rowOperation("private_document_uploads", uploadId, {
          doc_id: id,
          client_mutation_id: mutation,
          storage_object_id: null,
          ...identity,
          file_name: input.name,
          content_state: "uploading",
          metadata_json: JSON.stringify({ target_table: "files" }),
        }),
      ],
    );
    const prepared = await client.request(
      "POST",
      `/tables/private_document_uploads/rows/${uploadId}/objects`,
      {
        client_mutation_id: mutation,
        sha256_hex: hash,
        size_bytes: input.bytes.length,
        file_name: input.name,
        content_type: input.mime,
      },
    );
    if (
      prepared.logical_table !== "private_document_uploads" ||
      prepared.row_key !== uploadId ||
      prepared.sha256_hex !== hash ||
      Number(prepared.size_bytes) !== input.bytes.length
    )
      throw new AppDataError("file_private_object_mismatch");
    const uploaded = await this.objects.upload(
      "private_document_uploads",
      uploadId,
      prepared,
      input.bytes,
    );
    await this.authorize(input.channelId);
    const prior = input.baseVersionId
      ? await client.row("file_versions", uuid(input.baseVersionId))
      : null;
    if (prior && prior.file_id !== id)
      throw new AppDataError("file_version_binding_mismatch");
    const versionNumber = prior
      ? (BigInt(decimal(prior.saved_row_version)) + 1n).toString()
      : "1";
    return this.writer.transaction(
      `file-publish:${input.key}`,
      { id, hash, base: input.baseVersionId ?? null, metadata: input.metadata },
      async () => [
        rowOperation(
          "file_versions",
          versionId,
          {
            file_id: id,
            saved_row_version: versionNumber,
            display_name: input.name,
            storage_object_id: uploaded.object_id,
            ...identity,
            metadata_json: JSON.stringify({
              base_version_id: input.baseVersionId ?? null,
            }),
          },
          input.channelId,
        ),
        rowOperation(
          "files",
          id,
          {
            display_name: input.name,
            storage_object_id: uploaded.object_id,
            ...identity,
            current_version_id: versionId,
            content_state: "ready",
            metadata_json: JSON.stringify(input.metadata),
          },
          undefined,
          decimal(head.row_version),
        ),
        {
          kind: "object_publish",
          source_table: "private_document_uploads",
          source_key: uploadId,
          object_id: uploaded.object_id,
          table: "files",
          key: id,
        },
        {
          kind: "object_publish",
          source_table: "private_document_uploads",
          source_key: uploadId,
          object_id: uploaded.object_id,
          table: "file_versions",
          key: versionId,
        },
      ],
    );
  }
  async goal(
    id: string,
  ): Promise<{ file: JsonRecord; version: JsonRecord; goal: JsonRecord }> {
    const { file, version, bytes } = await this.read(id);
    let metadata: JsonRecord;
    try {
      metadata = object(JSON.parse(String(file.metadata_json)));
    } catch {
      throw new AppDataError("goal_metadata_invalid");
    }
    if (
      file.content_type !== GOAL_FILE_MIME ||
      object(metadata.goal).schema_version !== 1 ||
      bytes.length > 262144
    )
      throw new AppDataError("goal_format_unsupported");
    const goal = object(JSON.parse(Buffer.from(bytes).toString("utf8")));
    if (
      goal.schema !== "ambulando.goal" ||
      goal.schema_version !== 1 ||
      typeof goal.name !== "string" ||
      !goal.name.trim() ||
      goal.name.length > 120 ||
      typeof goal.description !== "string" ||
      !goal.description.trim() ||
      goal.description.length > 2000
    )
      throw new AppDataError("goal_content_invalid");
    return { file, version, goal };
  }
}
