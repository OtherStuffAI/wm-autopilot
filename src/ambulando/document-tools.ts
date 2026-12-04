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

export interface DocumentBase {
  rowVersion: string;
  bodySha256: string;
}
/** Fenced Doc saves. Failed/stale publication retains owner-private bytes and a durable recovery record. */
export class AmbulandoDocumentTools {
  constructor(
    private readonly writer: AmbulandoWriter,
    private readonly objects: AppDataObjects,
    private readonly authorize: (channel?: string) => Promise<void>,
  ) {}
  async read(id: string): Promise<{ doc: JsonRecord; bytes: Uint8Array }> {
    await this.authorize();
    const doc = await this.writer.client.row("docs", uuid(id));
    await this.authorize(String(doc.container_id));
    if (doc.deleted_at != null || doc.content_state !== "ready")
      throw new AppDataError("document_content_unavailable");
    const bytes = await this.objects.read(
      "docs",
      id,
      uuid(doc.storage_object_id),
      String(doc.sha256_hex),
      decimal(doc.size_bytes),
    );
    return { doc, bytes };
  }
  async save(input: {
    id?: string;
    key: string;
    channelId: string;
    title: string;
    mime: string;
    bytes: Uint8Array;
    base?: DocumentBase;
    editorSessionId: string;
  }): Promise<{ state: "saved" | "recovery"; record: JsonRecord }> {
    await this.authorize(input.channelId);
    const client = this.writer.client;
    const b = client.binding;
    if (
      !input.title.trim() ||
      input.title.length > 512 ||
      input.bytes.length < 1 ||
      input.bytes.length > 8_388_608
    )
      throw new AppDataError("document_identity_invalid");
    const id = input.id
      ? uuid(input.id)
      : nameUuid(
          `ambulando:autopilot:doc:${b.workspaceId}:${b.appNpub}:${b.signerNpub}:${input.key}`,
        );
    const mutation = nameUuid(
        `ambulando:autopilot:doc-save:${b.workspaceId}:${id}:${input.key}`,
      ),
      uploadId = nameUuid(`ambulando:autopilot:doc-upload:${mutation}`);
    const hash = byteHash(input.bytes),
      identity = {
        content_type: input.mime,
        sha256_hex: hash,
        size_bytes: String(input.bytes.length),
      };
    if (!input.id)
      await this.writer.transaction(
        `doc-create:${input.key}`,
        { id, title: input.title, mime: input.mime },
        async () => [
          rowOperation(
            "docs",
            id,
            {
              title: input.title,
              content_type: input.mime,
              sha256_hex: "",
              size_bytes: "0",
              content_state: "uploading",
              metadata_json: "{}",
            },
            input.channelId,
          ),
        ],
      );
    const head = await client.row("docs", id);
    await this.authorize(String(head.container_id));
    if (head.container_id !== input.channelId)
      throw new AppDataError("document_channel_mismatch");
    await this.writer.transaction(
      `doc-private:${input.key}`,
      { id, identity },
      async () => [
        rowOperation("private_document_uploads", uploadId, {
          doc_id: id,
          client_mutation_id: mutation,
          storage_object_id: null,
          ...identity,
          file_name: "document",
          content_state: "uploading",
          metadata_json: JSON.stringify({ target_table: "docs" }),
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
        file_name: "document",
        content_type: input.mime,
      },
    );
    if (
      prepared.logical_table !== "private_document_uploads" ||
      prepared.row_key !== uploadId ||
      prepared.sha256_hex !== hash ||
      Number(prepared.size_bytes) !== input.bytes.length
    )
      throw new AppDataError("document_private_object_mismatch");
    const uploaded = await this.objects.upload(
      "private_document_uploads",
      uploadId,
      prepared,
      input.bytes,
    );
    const recovery = async (): Promise<{
      state: "recovery";
      record: JsonRecord;
    }> => {
      const recoveryId = nameUuid(
        `ambulando:autopilot:doc-recovery:${mutation}`,
      );
      const result = await this.writer.transaction(
        `doc-recovery:${input.key}`,
        { id, hash, base: input.base ?? null },
        async () => [
          rowOperation("doc_recovery_versions", recoveryId, {
            doc_id: id,
            private_upload_id: uploadId,
            base_row_version: input.base?.rowVersion ?? "0",
            storage_object_id: uploaded.object_id,
            ...identity,
            edit_session_id: uuid(input.editorSessionId),
            recovered: false,
            metadata_json: JSON.stringify({
              title: input.title,
              base_body_sha256: input.base?.bodySha256 ?? null,
            }),
          }),
        ],
      );
      return { state: "recovery", record: result };
    };
    const publishKey = `doc-publish:${input.key}`;
    if (
      input.id &&
      !this.writer.hasIntent(publishKey) &&
      (!input.base ||
        head.row_version !== input.base.rowVersion ||
        head.sha256_hex !== input.base.bodySha256)
    )
      return recovery();
    if (this.writer.hasIntent(publishKey)) {
      try {
        return {
          state: "saved",
          record: await this.writer.transaction(
            publishKey,
            { id, hash, base: input.base ?? null, title: input.title },
            async () => {
              throw new AppDataError("document_saved_intent_missing");
            },
          ),
        };
      } catch (error) {
        if (
          error instanceof AppDataError &&
          error.status === 409 &&
          [
            "row_conflict",
            "edit_session_invalid",
            "edit_session_held",
          ].includes(error.code)
        )
          return recovery();
        throw error;
      }
    }
    let lease: JsonRecord | undefined;
    try {
      // Lease token is stored only in the private local exact write-intent DB, never in prompts or shared rows.
      const acquired = await client.request(
        "POST",
        `/tables/docs/rows/${id}/edit-sessions/acquire`,
        {
          client_mutation_id: mutation,
          editor_session_id: uuid(input.editorSessionId),
          mode: "exclusive",
          ttl_seconds: 120,
        },
      );
      lease = object(acquired.session);
      if (
        lease.holder_actor_npub !== b.signerNpub ||
        lease.editor_session_id !== input.editorSessionId ||
        lease.mode !== "exclusive" ||
        typeof lease.lease_token !== "string"
      )
        throw new AppDataError("document_lease_binding_invalid");
      const versionId = nameUuid(`ambulando:autopilot:doc-version:${mutation}`);
      const result = await this.writer.transaction(
        publishKey,
        { id, hash, base: input.base ?? null, title: input.title },
        async () => [
          {
            kind: "edit_session_assert",
            table: "docs",
            key: id,
            lease_id: uuid(lease!.id),
            lease_token: lease!.lease_token,
            editor_session_id: input.editorSessionId,
          },
          rowOperation(
            "doc_versions",
            versionId,
            {
              doc_id: id,
              saved_row_version: (
                BigInt(decimal(head.row_version)) + 1n
              ).toString(),
              title: input.title,
              storage_object_id: uploaded.object_id,
              ...identity,
              metadata_json: "{}",
            },
            input.channelId,
          ),
          rowOperation(
            "docs",
            id,
            {
              title: input.title,
              storage_object_id: uploaded.object_id,
              ...identity,
              current_version_id: versionId,
              content_state: "ready",
            },
            undefined,
            decimal(head.row_version),
          ),
          {
            kind: "object_publish",
            source_table: "private_document_uploads",
            source_key: uploadId,
            object_id: uploaded.object_id,
            table: "docs",
            key: id,
          },
          {
            kind: "object_publish",
            source_table: "private_document_uploads",
            source_key: uploadId,
            object_id: uploaded.object_id,
            table: "doc_versions",
            key: versionId,
          },
        ],
      );
      return { state: "saved", record: result };
    } catch (error) {
      if (
        error instanceof AppDataError &&
        error.status === 409 &&
        ["row_conflict", "edit_session_invalid", "edit_session_held"].includes(
          error.code,
        )
      )
        return recovery();
      throw error;
    } finally {
      if (lease)
        await client.request(
          "POST",
          `/tables/docs/rows/${id}/edit-sessions/${uuid(lease.id)}/release`,
          {
            client_mutation_id: nameUuid(`release:${mutation}`),
            lease_token: lease.lease_token,
          },
        );
    }
  }
}
