import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Source provenance is checked before fetching bytes; authorization remains in Tower. */
export async function downloadMessageAttachment(input: {
  workspaceId: string;
  messageId: string;
  objectId: string;
  outPath: string;
  readMessage: () => Promise<Record<string, unknown>>;
  readContent: () => Promise<{ bytes: Uint8Array; contentType: string }>;
}) {
  const source = await input.readMessage();
  const message = source.message as Record<string, unknown> | undefined;
  if (!message || message.id !== input.messageId || message.workspace_id !== input.workspaceId || !Array.isArray(message.attachments)) {
    throw new Error("Source message is missing canonical identity/workspace/attachments; attachment was not downloaded.");
  }
  const attachment = message.attachments.find((value: unknown) => {
    if (!value || typeof value !== "object") return false;
    const record = value as Record<string, unknown>;
    return (record.storage_object_id ?? record.storageObjectId ?? record.object_id) === input.objectId;
  });
  if (!attachment) throw new Error("Storage object is not attached to the source message; read the authoritative thread and use its storage object ID.");
  const { bytes, contentType } = await input.readContent();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (typeof attachment.sha256_hex === "string" && attachment.sha256_hex.toLowerCase() !== sha256) throw new Error("Attachment SHA-256 mismatch; output was not written.");
  if (typeof attachment.size_bytes === "number" && attachment.size_bytes !== bytes.byteLength) throw new Error("Attachment size mismatch; output was not written.");
  await mkdir(dirname(input.outPath), { recursive: true });
  await writeFile(input.outPath, bytes, { flag: "wx", mode: 0o600 });
  return { ok: true, workspaceId: input.workspaceId, messageId: input.messageId, storageObjectId: input.objectId,
    outPath: input.outPath, contentType, sizeBytes: bytes.byteLength, sha256 };
}
