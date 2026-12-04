import {
  AppDataClient,
  AppDataError,
  decimal,
  type JsonRecord,
} from "../app-data/client";
import { AmbulandoWriter, rowOperation } from "./writer";
import { nameUuid } from "./stable-id";
import { object } from "../app-data/client";
import { verifyCommentSource } from "./comment-source";
import type { CommentTable } from "./comment-tools";
import { sha256, verifyMessageSource } from "./message-source";

export {
  notificationId,
  notificationRegistryV1,
} from "./notification-contract";
import type { NotificationSource } from "./notification-contract";
import { AmbulandoNotificationInbox } from "./notification-inbox";

/** Writes content-free, explicitly delegated recipient inbox records. No transport/delivery claim follows this commit. */
export class AmbulandoNotificationProducer {
  private readonly inbox: AmbulandoNotificationInbox;
  constructor(
    private readonly client: AppDataClient,
    private readonly writer: AmbulandoWriter,
    private readonly authorizeProducer: (channelId?: string) => Promise<void>,
  ) {
    this.inbox = new AmbulandoNotificationInbox(client, writer);
  }
  /** Only currently explicit recipient heads are candidates; no enrollment is inferred from a mention. */
  async onMention(mentionId: string): Promise<void> {
    const mention = await this.client.row("message_mentions", mentionId);
    if (
      mention.deleted_at != null ||
      typeof mention.mentioned_actor_id !== "string"
    )
      return;
    const heads = await this.client.rows("notification_heads", [
      { column: "owner_actor_id", op: "eq", value: mention.mentioned_actor_id },
    ]);
    if (!heads.length) return;
    if (heads.length !== 1)
      throw new AppDataError("notification_head_duplicate");
    await this.mention(mentionId);
  }
  async mention(
    mentionId: string,
    attempt = 0,
  ): Promise<{
    state: "recorded" | "disabled" | "before_inbox";
    itemId?: string;
    changeSeq?: string;
  }> {
    await this.authorizeProducer();
    await this.client.ready([
      "notification_heads",
      "notification_items",
      "notification_changes",
      "notification_producer_receipts",
      "notification_rules",
    ]);
    const directory = await this.client.authority();
    const producer = directory.find(
      (actor) => actor.npub === this.client.binding.signerNpub,
    );
    const mention = await this.client.row("message_mentions", mentionId);
    const recipient = directory.find(
      (actor) =>
        actor.actor_id === mention.mentioned_actor_id &&
        actor.npub === mention.mentioned_npub,
    );
    if (!producer || !recipient || typeof mention.message_id !== "string")
      throw new AppDataError("notification_recipient_unavailable");
    const message = await this.client.row("messages", mention.message_id);
    const [thread, channel] = await Promise.all([
      this.client.row("threads", String(message.thread_id)),
      this.client.row("channels", String(message.container_id)),
    ]);
    const source = verifyMessageSource(
      this.client.binding,
      message,
      mention,
      directory,
      thread,
      channel,
      { npub: String(recipient.npub), kind: String(recipient.kind) },
    );
    const input: NotificationSource = {
      recipientActorId: String(recipient.actor_id),
      producerActorId: String(producer.actor_id),
      category: "mention",
      table: "messages",
      id: source.messageId,
      eventId: source.eventId,
      version: source.rowVersion,
      actorId: String(message.created_by_actor_id),
      occurredAt: String(message.created_at),
      target: {
        kind: "message",
        channel_id: source.channelId,
        thread_id: source.threadId,
        message_id: source.messageId,
      },
    };
    await this.authorizeProducer(source.channelId);
    return this.inbox.record(
      input,
      async () => {
        const current = await this.client.row("messages", source.messageId);
        if (
          current.instruction_event_json !== message.instruction_event_json ||
          current.row_version !== source.rowVersion ||
          current.deleted_at != null
        )
          throw new AppDataError("notification_source_changed");
        await this.authorizeProducer(source.channelId);
        return input;
      },
      attempt,
    );
  }
  async onTask(taskId: string): Promise<void> {
    const row = await this.client.row("tasks", taskId);
    if (row.deleted_at != null || typeof row.assigned_to_actor_id !== "string")
      return;
    await this.authorizeProducer(String(row.container_id));
    const heads = await this.client.rows("notification_heads", [
      { column: "owner_actor_id", op: "eq", value: row.assigned_to_actor_id },
    ]);
    if (!heads.length) return;
    if (decimal(row.row_version) !== "1") {
      const previousVersion = (
        BigInt(decimal(row.row_version)) - 1n
      ).toString();
      const history = await this.client.request(
        "GET",
        `/tables/tasks/rows/${taskId}/history?after_version=${BigInt(row.row_version as string) - 2n}&limit=100`,
      );
      if (!Array.isArray(history.revisions))
        throw new AppDataError("notification_task_history_invalid");
      const previous = history.revisions
        .map(object)
        .find((value) => value.row_version === previousVersion);
      if (!previous)
        throw new AppDataError("notification_task_history_missing");
      if (
        object(previous.row).assigned_to_actor_id === row.assigned_to_actor_id
      )
        return;
    }
    const directory = await this.client.authority(),
      producer = directory.find(
        (actor) => actor.npub === this.client.binding.signerNpub,
      );
    if (
      !producer ||
      !directory.some((actor) => actor.actor_id === row.assigned_to_actor_id)
    )
      throw new AppDataError("notification_recipient_unavailable");
    const eventId = sha256(
      JSON.stringify([
        "ambulando-task-assignment-v1",
        this.client.binding.workspaceId,
        this.client.binding.appNpub,
        taskId,
        row.row_version,
        row.assigned_to_actor_id,
      ]),
    );
    const input: NotificationSource = {
      recipientActorId: String(row.assigned_to_actor_id),
      producerActorId: String(producer.actor_id),
      category: "task_assignment",
      table: "tasks",
      id: taskId,
      eventId,
      version: decimal(row.row_version),
      actorId: String(row.created_by_actor_id),
      occurredAt: String(row.updated_at),
      target: { kind: "task", channel_id: row.container_id, task_id: taskId },
    };
    await this.inbox.record(input, async () => {
      const current = await this.client.row("tasks", taskId);
      await this.authorizeProducer(String(current.container_id));
      if (
        current.row_version !== row.row_version ||
        current.assigned_to_actor_id !== row.assigned_to_actor_id ||
        current.deleted_at != null
      )
        throw new AppDataError("notification_source_changed");
      return input;
    });
  }
  async onComment(table: CommentTable, id: string): Promise<void> {
    const row = await this.client.row(table, id);
    if (row.deleted_at != null) return;
    const metadata = object(JSON.parse(String(row.metadata_json)));
    if (
      metadata.mentions === undefined ||
      (Array.isArray(metadata.mentions) && metadata.mentions.length === 0)
    )
      return;
    await this.authorizeProducer(String(row.container_id));
    const parentTable =
        table === "task_comments"
          ? "tasks"
          : table === "doc_comments"
            ? "docs"
            : "files",
      column =
        table === "task_comments"
          ? "task_id"
          : table === "doc_comments"
            ? "doc_id"
            : "file_id";
    const directory = await this.client.authority(),
      parent = await this.client.row(parentTable, String(row[column]));
    const proof = verifyCommentSource(
        this.client.binding,
        table,
        row,
        parent,
        directory,
      ),
      producer = directory.find(
        (actor) => actor.npub === this.client.binding.signerNpub,
      );
    if (!producer) throw new AppDataError("notification_producer_unavailable");
    let priorRecipients = new Set<string>();
    if (proof.version !== "1") {
      const history = await this.client.request(
        "GET",
        `/tables/${table}/rows/${id}/history?after_version=${BigInt(proof.version) - 2n}&limit=100`,
      );
      if (!Array.isArray(history.revisions))
        throw new AppDataError("notification_comment_history_invalid");
      const previous = history.revisions
        .map(object)
        .find(
          (value) =>
            value.row_version === (BigInt(proof.version) - 1n).toString(),
        );
      if (!previous)
        throw new AppDataError("notification_comment_history_missing");
      const prior = verifyCommentSource(
        this.client.binding,
        table,
        object(previous.row),
        parent,
        directory,
      );
      priorRecipients = new Set(
        prior.mentions.map((mention) => String(mention.npub)),
      );
    }
    for (const mention of proof.mentions) {
      if (priorRecipients.has(String(mention.npub))) continue;
      const recipient = directory.find((actor) => actor.npub === mention.npub);
      if (!recipient)
        throw new AppDataError("notification_recipient_unavailable");
      const heads = await this.client.rows("notification_heads", [
        { column: "owner_actor_id", op: "eq", value: recipient.actor_id },
      ]);
      if (!heads.length) continue;
      const input: NotificationSource = {
        recipientActorId: String(recipient.actor_id),
        producerActorId: String(producer.actor_id),
        category: "comment_tag",
        table,
        id,
        eventId: proof.eventId,
        version: proof.version,
        actorId: proof.actorId,
        occurredAt: String(row.updated_at),
        target: {
          kind:
            parentTable === "tasks"
              ? "task"
              : parentTable === "docs"
                ? "document"
                : "file",
          channel_id: row.container_id,
          [column]: parent.id,
        },
      };
      await this.inbox.record(input, async () => {
        const current = await this.client.row(table, id);
        await this.authorizeProducer(String(current.container_id));
        const verified = verifyCommentSource(
          this.client.binding,
          table,
          current,
          await this.client.row(parentTable, String(current[column])),
          await this.client.authority(),
        );
        if (
          verified.eventId !== proof.eventId ||
          verified.version !== proof.version
        )
          throw new AppDataError("notification_source_changed");
        return input;
      });
    }
  }
}
