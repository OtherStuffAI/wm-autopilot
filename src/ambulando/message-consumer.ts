import {
  AppDataClient,
  AppDataError,
  decimal,
  object,
  type JsonRecord,
} from "../app-data/client";
import { AmbulandoConsumerStore, type Admission } from "./consumer-store";
import {
  verifyMessageSource,
  type VerifiedMessageSource,
} from "./message-source";

import type { AmbulandoDispatch, ConsumerAuthority } from "./consumer-contract";
export type { AmbulandoDispatch, ConsumerAuthority } from "./consumer-contract";
export class AmbulandoMessageConsumer {
  constructor(
    private readonly client: AppDataClient,
    private readonly store: AmbulandoConsumerStore,
    private readonly authority: ConsumerAuthority,
    private readonly dispatch: AmbulandoDispatch,
    private readonly onMention?: (mentionId: string) => Promise<void>,
    private readonly onRow?: (table: string, id: string) => Promise<void>,
    private readonly onAfterSync?: () => Promise<void>,
    /** Re-verifies a source admitted by an owner's Inbox assignment instead of a mention. */
    private readonly reverifyAssigned?: (
      source: VerifiedMessageSource,
    ) => Promise<VerifiedMessageSource>,
  ) {}
  private async assigned(source: VerifiedMessageSource): Promise<boolean> {
    if (!this.reverifyAssigned) throw new AppDataError("message_source_invalid");
    return (
      JSON.stringify(await this.reverifyAssigned(source)) ===
      JSON.stringify(source)
    );
  }
  private async graph(): Promise<string> {
    const graph = await this.client.request("GET", "/resources/graph");
    if (
      graph.workspace_id !== this.client.binding.workspaceId ||
      graph.app_npub !== this.client.binding.appNpub
    )
      throw new AppDataError("graph_binding_mismatch");
    return decimal(graph.access_revision);
  }
  async verify(mentionId: string): Promise<VerifiedMessageSource> {
    const mention = await this.client.row("message_mentions", mentionId);
    if (typeof mention.message_id !== "string")
      throw new AppDataError("message_source_invalid");
    const message = await this.client.row("messages", mention.message_id);
    if (
      typeof message.thread_id !== "string" ||
      typeof message.container_id !== "string"
    )
      throw new AppDataError("message_source_invalid");
    const [thread, channel, directory] = await Promise.all([
      this.client.row("threads", message.thread_id),
      this.client.row("channels", message.container_id),
      this.authority.directory(),
    ]);
    await this.client.guard();
    const source = verifyMessageSource(
      this.client.binding,
      message,
      mention,
      directory,
      thread,
      channel,
    );
    if (this.authority.authorizeSource)
      await this.authority.authorizeSource(source);
    else {
      await this.authority.target();
      await this.authority.authorizeAuthor?.(source.authorNpub);
    }
    // A branch link does not grant the root source. Read each parent thread/root independently under this signer.
    const seen = new Set<string>();
    let current = thread;
    for (let depth = 0; depth < 16; depth++) {
      if (typeof current.source_message_id === "string")
        await this.client.row("messages", current.source_message_id);
      if (current.parent_thread_id == null) return source;
      if (
        typeof current.parent_thread_id !== "string" ||
        seen.has(current.parent_thread_id)
      )
        throw new AppDataError("message_source_invalid");
      seen.add(current.parent_thread_id);
      current = await this.client.row("threads", current.parent_thread_id);
      if (
        current.deleted_at != null ||
        current.container_id !== message.container_id
      )
        throw new AppDataError("message_source_invalid");
    }
    throw new AppDataError("message_source_invalid");
  }
  /** Already-admitted work retains its signed original intent through ordinary edits, under current source ACL. */
  async verifyRetained(source: VerifiedMessageSource): Promise<void> {
    if (source.intake) {
      if (await this.assigned(source)) return;
      throw new AppDataError("message_source_invalid");
    }
    const mentions = await this.client.rows("message_mentions", [
      { column: "message_id", op: "eq", value: source.messageId },
    ]);
    for (const mention of mentions.filter(
      (row) =>
        row.deleted_at == null && row.mentioned_npub === source.recipientNpub,
    )) {
      const current = await this.verify(String(mention.id));
      if (JSON.stringify(current) === JSON.stringify(source)) return;
      if (
        current.channelId !== source.channelId ||
        current.threadId !== source.threadId ||
        current.authorNpub !== source.authorNpub ||
        BigInt(current.rowVersion) <= BigInt(source.rowVersion)
      )
        continue;
      const page = await this.client.request(
        "GET",
        `/tables/messages/rows/${source.messageId}/history?after_version=${BigInt(source.rowVersion) - 1n}&limit=100`,
      );
      if (!Array.isArray(page.revisions))
        throw new AppDataError("message_history_invalid");
      const revision = page.revisions
        .map(object)
        .find((row) => row.row_version === source.rowVersion);
      if (!revision) throw new AppDataError("message_history_missing");
      const original = this.client.validateRow(revision.row, source.messageId);
      const metadata = object(JSON.parse(String(original.metadata_json)));
      if (!Array.isArray(metadata.mentions))
        throw new AppDataError("message_history_invalid");
      const structured = metadata.mentions
        .map(object)
        .filter(
          (value) =>
            value.type === "agent" && value.npub === source.recipientNpub,
        );
      if (structured.length !== 1)
        throw new AppDataError("message_history_invalid");
      const historicalMention = {
        ...mention,
        label: structured[0]!.label,
        created_by_actor_id: original.created_by_actor_id,
        updated_by_actor_id: original.created_by_actor_id,
        metadata_json: JSON.stringify({
          source_event_id: source.eventId,
          source_row_version: source.rowVersion,
          source_author_npub: source.authorNpub,
          body_sha256: source.bodySha256,
        }),
      };
      const verified = verifyMessageSource(
        this.client.binding,
        original,
        historicalMention,
        await this.authority.directory(),
        await this.client.row("threads", source.threadId),
        await this.client.row("channels", source.channelId),
      );
      if (JSON.stringify(verified) === JSON.stringify(source)) return;
    }
    throw new AppDataError("message_source_invalid");
  }
  private async isNewMention(source: VerifiedMessageSource): Promise<boolean> {
    if (source.rowVersion === "1") return true;
    const previousVersion = (BigInt(source.rowVersion) - 1n).toString();
    const page = await this.client.request(
      "GET",
      `/tables/messages/rows/${source.messageId}/history?after_version=${BigInt(source.rowVersion) - 2n}&limit=100`,
    );
    if (!Array.isArray(page.revisions))
      throw new AppDataError("message_history_invalid");
    const prior = page.revisions
      .map(object)
      .find((revision) => revision.row_version === previousVersion);
    if (!prior) throw new AppDataError("message_history_missing");
    const row = this.client.validateRow(prior.row, source.messageId);
    if (
      row.row_version !== previousVersion ||
      row.created_by_actor_id !== row.updated_by_actor_id
    )
      throw new AppDataError("message_history_invalid");
    let metadata: JsonRecord;
    try {
      metadata = object(JSON.parse(String(row.metadata_json)));
    } catch {
      throw new AppDataError("message_history_invalid");
    }
    if (!Array.isArray(metadata.mentions))
      throw new AppDataError("message_history_invalid");
    // Historical structured claims cannot introduce authority: retained recipients must also appear in signed text.
    const retained = metadata.mentions
      .map(object)
      .filter(
        (mention) =>
          mention.type === "agent" && mention.npub === source.recipientNpub,
      );
    if (!retained.length) return true;
    const { verifyEvent, nip19 } = await import("nostr-tools");
    const event = JSON.parse(String(row.instruction_event_json));
    if (
      !verifyEvent(event) ||
      nip19.npubEncode(event.pubkey) !== source.authorNpub ||
      event.content !== row.body ||
      retained.length !== 1 ||
      typeof retained[0]!.label !== "string" ||
      !event.content.includes(
        `@[${retained[0]!.label}](mention:agent:${source.recipientNpub})`,
      )
    )
      throw new AppDataError("message_history_invalid");
    return false;
  }
  async pollOnce(): Promise<void> {
    await this.client.ready(
      ["messages", "message_mentions", "threads", "channels"],
      ["creator_bound_references_v1"],
    );
    await this.authority.target();
    const before = await this.graph();
    const state = this.store.state(this.client.binding);
    if (state.accessRevision !== null && state.accessRevision !== before)
      this.store.reset(this.client.binding);
    const cursor = this.store.state(this.client.binding).cursor;
    let page: JsonRecord;
    try {
      page = await this.client.request("POST", "/sync", { cursor, limit: 200 });
    } catch (error) {
      if (
        error instanceof AppDataError &&
        ["reset_required", "access_changed"].includes(error.code)
      )
        this.store.reset(this.client.binding);
      throw error;
    }
    if (
      !Array.isArray(page.rows) ||
      page.rows.length > 200 ||
      typeof page.cursor !== "string" ||
      !page.cursor ||
      !["snapshot", "delta"].includes(String(page.phase)) ||
      typeof page.has_more !== "boolean"
    )
      throw new AppDataError("malformed_sync_page");
    const sources: VerifiedMessageSource[] = [];
    for (const value of page.rows) {
      const entry = object(value);
      if (
        ["tasks", "task_comments", "doc_comments", "file_comments"].includes(
          String(entry.logical_table),
        )
      ) {
        const changed = this.client.validateRow(entry.row);
        if (
          changed.deleted_at == null &&
          typeof changed.id === "string" &&
          (!this.client.binding.channelId ||
            changed.container_id === this.client.binding.channelId)
        )
          await this.onRow?.(String(entry.logical_table), changed.id);
      }
      if (entry.logical_table !== "message_mentions") continue;
      if (
        this.client.binding.channelId &&
        object(entry.row).container_id !== this.client.binding.channelId
      )
        continue;
      const row = this.client.validateRow(entry.row);
      if (row.deleted_at != null) continue;
      if (typeof row.id !== "string")
        throw new AppDataError("malformed_sync_row");
      await this.onMention?.(row.id);
      if (
        row.mentioned_npub !== this.client.binding.signerNpub ||
        row.mention_kind !== "agent"
      )
        continue;
      if (typeof row.id !== "string")
        throw new AppDataError("malformed_sync_row");
      try {
        const source = await this.verify(row.id);
        if (await this.isNewMention(source)) sources.push(source);
      } catch (error) {
        // Definitive invalid/stale/deleted/denied sources are not executable. Transient failures retain the cursor.
        if (
          !(error instanceof AppDataError) ||
          (error.status !== 404 &&
            ![
              "message_source_invalid",
              "runtime_instructor_denied",
              "runtime_source_channel_mismatch",
            ].includes(error.code))
        )
          throw error;
      }
    }
    if (before !== (await this.graph()))
      throw new AppDataError("access_changed");
    await this.client.guard();
    this.store.admitPage(this.client.binding, page.cursor, before, sources);
    await this.onAfterSync?.();
    await this.drain();
  }
  async drain(): Promise<void> {
    for (const admission of this.store.pending(this.client.binding))
      await this.execute(admission);
  }
  private async execute(admission: Admission): Promise<void> {
    await this.client.guard();
    if (admission.state === "submitting" || admission.state === "accepted") {
      if (admission.sessionId?.startsWith("already-ready:")) {
        this.store.transition(
          this.client.binding,
          admission.intentKey,
          admission.state,
          "completed",
          admission.sessionId,
        );
        return;
      }
      let evidence;
      try {
        evidence = await this.dispatch.reconcile(admission.intentKey);
      } catch (error) {
        if (
          error instanceof AppDataError &&
          (error.status === 404 ||
            ["message_source_invalid", "runtime_instructor_denied"].includes(
              error.code,
            ))
        ) {
          this.store.transition(
            this.client.binding,
            admission.intentKey,
            admission.state,
            "revoked",
          );
          return;
        }
        if (
          error instanceof AppDataError &&
          error.code === "agent_execution_failed"
        )
          this.store.transition(
            this.client.binding,
            admission.intentKey,
            admission.state,
            "failed",
          );
        throw error;
      }
      if (!evidence) throw new AppDataError("dispatch_submission_unresolved");
      this.store.transition(
        this.client.binding,
        admission.intentKey,
        admission.state,
        evidence.state,
        evidence.sessionId,
      );
      return;
    }
    const mentions = admission.source.intake
      ? []
      : await this.client.rows("message_mentions", [
          { column: "message_id", op: "eq", value: admission.source.messageId },
        ]);
    const ids = mentions.filter(
      (row) =>
        row.mentioned_npub === admission.source.recipientNpub &&
        row.deleted_at == null,
    );
    let live = false;
    if (admission.source.intake) {
      try {
        live = await this.assigned(admission.source);
      } catch (error) {
        if (
          !(error instanceof AppDataError) ||
          (error.status !== 404 &&
            ![
              "message_source_invalid",
              "runtime_instructor_denied",
              "runtime_source_channel_mismatch",
            ].includes(error.code))
        )
          throw error;
      }
    }
    for (const mention of ids) {
      try {
        if (
          JSON.stringify(await this.verify(String(mention.id))) ===
          JSON.stringify(admission.source)
        )
          live = true;
      } catch (error) {
        if (
          !(error instanceof AppDataError) ||
          (error.status !== 404 && error.code !== "message_source_invalid")
        )
          throw error;
      }
    }
    if (!live) {
      this.store.transition(
        this.client.binding,
        admission.intentKey,
        "pending",
        "revoked",
      );
      return;
    }
    await this.client.guard();
    this.store.transition(
      this.client.binding,
      admission.intentKey,
      "pending",
      "submitting",
    );
    let result: { sessionId: string };
    try {
      result = await this.dispatch.submit(
        admission.intentKey,
        admission.source,
      );
    } catch (error) {
      if (
        error instanceof AppDataError &&
        error.code === "inbox_preparation_lease_held"
      ) {
        // Another live worker already holds an unexpired lease; roll back to pending without spawning a duplicate worker.
        this.store.transition(
          this.client.binding,
          admission.intentKey,
          "submitting",
          "pending",
        );
        return;
      }
      throw error;
    }
    if (!result.sessionId)
      throw new AppDataError("dispatch_missing_session_evidence");
    this.store.transition(
      this.client.binding,
      admission.intentKey,
      "submitting",
      result.sessionId.startsWith("already-ready:") ? "completed" : "accepted",
      result.sessionId,
    );
  }
}
