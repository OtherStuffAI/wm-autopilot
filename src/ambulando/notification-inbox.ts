import {
  AppDataClient,
  AppDataError,
  decimal,
  type JsonRecord,
} from "../app-data/client";
import { AmbulandoWriter, rowOperation } from "./writer";
import {
  notificationId,
  notificationRule,
  type NotificationSource,
} from "./notification-contract";

export class AmbulandoNotificationInbox {
  constructor(
    private readonly client: AppDataClient,
    private readonly writer: AmbulandoWriter,
  ) {}
  async record(
    input: NotificationSource,
    verify: () => Promise<NotificationSource>,
    attempt = 0,
  ): Promise<{
    state: "recorded" | "disabled" | "before_inbox";
    itemId?: string;
    changeSeq?: string;
  }> {
    const owner = input.recipientActorId,
      b = this.client.binding;
    const headId = notificationId("head", b.workspaceId, owner);
    // A missing head means the recipient has not opted in. Never bootstrap it using the producer's authority.
    const head = await this.client.row("notification_heads", headId);
    if (
      head.owner_actor_id !== owner ||
      head.created_by_actor_id !== owner ||
      head.deleted_at != null ||
      !Number.isFinite(Date.parse(String(head.inbox_started_at)))
    )
      throw new AppDataError("notification_head_invalid");
    const occurred = Date.parse(input.occurredAt);
    if (!Number.isFinite(occurred))
      throw new AppDataError("notification_source_time_invalid");
    if (!Number.isFinite(Date.parse(String(head.created_at))))
      throw new AppDataError("notification_head_invalid");
    if (
      occurred <
      Math.max(
        Date.parse(String(head.inbox_started_at)),
        Date.parse(String(head.created_at)),
      )
    )
      return { state: "before_inbox" };
    const rules = await this.client.rows("notification_rules", [
      { column: "owner_actor_id", op: "eq", value: owner },
    ]);
    if (!notificationRule(rules, owner, input.category, "inbox"))
      return { state: "disabled" };
    const itemId = notificationId("item", b.workspaceId, owner, input.eventId);
    const receiptId = notificationId(
      "receipt",
      b.workspaceId,
      String(input.producerActorId),
      owner,
      input.eventId,
      input.version,
    );
    try {
      const receipt = await this.client.row(
        "notification_producer_receipts",
        receiptId,
      );
      if (
        receipt.owner_actor_id !== owner ||
        receipt.producer_actor_id !== input.producerActorId ||
        receipt.item_id !== itemId ||
        receipt.source_event_id !== input.eventId ||
        receipt.source_row_version !== input.version
      )
        throw new AppDataError("notification_receipt_invalid");
      return {
        state: "recorded",
        itemId,
        changeSeq: decimal(receipt.change_seq),
      };
    } catch (error) {
      if (!(error instanceof AppDataError) || error.status !== 404) throw error;
    }
    if (JSON.stringify(await verify()) !== JSON.stringify(input))
      throw new AppDataError("notification_source_changed");
    const seq = (BigInt(decimal(head.head_seq)) + 1n).toString();
    // Freeze and replay the exact transaction. Row-CAS conflicts surface for explicit reconciliation; no sequence guess.
    let result: JsonRecord;
    try {
      result = await this.writer.transaction(
        `notification:${receiptId}:${head.row_version}`,
        { receiptId },
        async () => [
          rowOperation(
            "notification_heads",
            headId,
            { head_seq: seq },
            undefined,
            decimal(head.row_version),
          ),
          rowOperation("notification_items", itemId, {
            owner_actor_id: owner,
            change_seq: seq,
            source_app_id: "ambulando",
            category: input.category,
            status: "active",
            source_table: input.table,
            source_id: input.id,
            source_event_id: input.eventId,
            source_row_version: input.version,
            source_actor_id: input.actorId,
            target_json: JSON.stringify(input.target),
            reasons_json: JSON.stringify([input.category]),
            occurred_at: input.occurredAt,
            read: false,
            dismissed: false,
            archived: false,
          }),
          rowOperation(
            "notification_changes",
            notificationId("change", b.workspaceId, owner, seq),
            {
              owner_actor_id: owner,
              change_seq: seq,
              item_id: itemId,
              change_type: "upsert",
              item_row_version: "1",
            },
          ),
          rowOperation("notification_producer_receipts", receiptId, {
            owner_actor_id: owner,
            producer_actor_id: input.producerActorId,
            source_event_id: input.eventId,
            source_row_version: input.version,
            item_id: itemId,
            change_seq: seq,
          }),
        ],
      );
    } catch (error) {
      if (
        !(error instanceof AppDataError) ||
        error.status !== 409 ||
        error.code !== "row_conflict" ||
        attempt >= 2
      )
        throw error;
      return this.record(await verify(), verify, attempt + 1);
    }
    const changes = (result.results as JsonRecord[]).find(
      (entry) => (entry.row as JsonRecord | undefined)?.id === receiptId,
    )?.row as JsonRecord | undefined;
    if (
      !changes ||
      changes.owner_actor_id !== owner ||
      changes.producer_actor_id !== input.producerActorId ||
      changes.item_id !== itemId
    )
      throw new AppDataError("notification_receipt_invalid");
    return {
      state: "recorded",
      itemId,
      changeSeq: decimal(changes.change_seq),
    };
  }
}
