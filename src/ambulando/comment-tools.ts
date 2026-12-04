import { AppDataError, npub, uuid, type JsonRecord } from "../app-data/client";
import { AmbulandoWriter, rowOperation, type MessageMention } from "./writer";
import { nameUuid } from "./stable-id";
import { sha256 } from "./message-source";

export type CommentTable = "task_comments" | "doc_comments" | "file_comments";
export class AmbulandoCommentTools {
  constructor(
    private readonly writer: AmbulandoWriter,
    private readonly authorize: (channel?: string) => Promise<void>,
  ) {}
  private parent(table: CommentTable) {
    return table === "task_comments"
      ? { table: "tasks", column: "task_id" }
      : table === "doc_comments"
        ? { table: "docs", column: "doc_id" }
        : { table: "files", column: "file_id" };
  }
  async list(table: CommentTable, parentId: string): Promise<JsonRecord[]> {
    await this.authorize();
    const parent = this.parent(table);
    const row = await this.writer.client.row(parent.table, uuid(parentId));
    await this.authorize(String(row.container_id));
    return this.writer.client.rows(table, [
      { column: parent.column, op: "eq", value: parentId },
    ]);
  }
  async create(
    table: CommentTable,
    parentId: string,
    body: string,
    key: string,
    mentions: MessageMention[] = [],
    parentCommentId?: string,
  ): Promise<JsonRecord> {
    await this.authorize();
    if (
      !body.trim() ||
      body !== body.trim() ||
      body.length > 32768 ||
      mentions.length > 32
    )
      throw new AppDataError("comment_body_invalid");
    const b = this.writer.client.binding,
      parent = this.parent(table);
    const source = await this.writer.client.row(parent.table, uuid(parentId));
    await this.authorize(String(source.container_id));
    const id = nameUuid(
      `ambulando:autopilot:comment:${b.workspaceId}:${b.appNpub}:${b.signerNpub}:${key}`,
    );
    return this.writer.transaction(
      `comment:${key}`,
      {
        table,
        parentId,
        body,
        mentions,
        parentCommentId: parentCommentId ?? null,
      },
      async () => {
        const directory = await this.writer.client.authority(),
          seen = new Set<string>();
        for (const mention of mentions) {
          npub(mention.npub);
          if (
            !["agent", "person"].includes(mention.type) ||
            !mention.label ||
            mention.label.length > 256 ||
            /[\]\r\n]/.test(mention.label) ||
            !body.includes(
              `@[${mention.label}](mention:${mention.type}:${mention.npub})`,
            ) ||
            seen.has(`${mention.type}:${mention.npub}`) ||
            !directory.some(
              (actor) =>
                actor.npub === mention.npub &&
                (actor.kind === "agent") === (mention.type === "agent"),
            )
          )
            throw new AppDataError("comment_mention_invalid");
          seen.add(`${mention.type}:${mention.npub}`);
        }
        if (parentCommentId) {
          const comment = await this.writer.client.row(
            table,
            uuid(parentCommentId),
          );
          if (comment[parent.column] !== parentId)
            throw new AppDataError("comment_parent_mismatch");
        }
        const event = await this.writer.sign({
          kind: 33358,
          created_at: Math.floor(Date.now() / 1000),
          content: body,
          tags: [
            ["protocol", "flightdeck_pg_message_instruction"],
            ["purpose", "ambulando_comment_v1"],
            ["workspace_id", b.workspaceId],
            ["app_npub", b.appNpub],
            ["record_id", id],
            ["channel_id", String(source.container_id)],
            ["source_table", table],
            ["parent_id", parentId],
            ["source_row_version", "1"],
            ["body_sha256", sha256(body)],
          ],
        });
        const { content, ...detached } = event;
        const metadata = JSON.stringify({
          mentions,
          authored_comment_v1: { version: 1, event: detached },
        });
        if (Buffer.byteLength(metadata) > 32768)
          throw new AppDataError("comment_metadata_limit");
        return [
          rowOperation(
            table,
            id,
            {
              [parent.column]: parentId,
              body,
              status: "open",
              parent_comment_id: parentCommentId ?? null,
              metadata_json: metadata,
            },
            String(source.container_id),
          ),
        ];
      },
    );
  }
}
