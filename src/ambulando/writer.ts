import { randomUUID } from "node:crypto";
import {
  verifyEvent,
  nip19,
  type Event,
  type EventTemplate,
} from "nostr-tools";
import {
  AppDataClient,
  AppDataError,
  decimal,
  object,
  uuid,
  type JsonRecord,
} from "../app-data/client";
import { AmbulandoConsumerStore } from "./consumer-store";
import { nameUuid } from "./stable-id";
import { sha256 } from "./message-source";

export interface MessageMention {
  type: "agent" | "person";
  npub: string;
  label: string;
}
export function rowOperation(
  table: string,
  key: string,
  data: JsonRecord,
  container?: string,
  version = "0",
): JsonRecord {
  uuid(key);
  decimal(version);
  return {
    kind: version === "0" ? "row_insert" : "row_update",
    table,
    key,
    expected_row_version: version,
    data,
    ...(container ? { container_id: uuid(container) } : {}),
  };
}
/** App-owned atomic row mapping. Exact frozen intent bytes are retained across unknown results. */
export class AmbulandoWriter {
  constructor(
    readonly client: AppDataClient,
    private readonly store: AmbulandoConsumerStore,
    private readonly signEvent: (event: EventTemplate) => Promise<Event>,
  ) {}
  async sign(template: EventTemplate): Promise<Event> {
    await this.client.guard();
    const event = await this.signEvent(template);
    await this.client.guard();
    if (
      !verifyEvent(event) ||
      nip19.npubEncode(event.pubkey) !== this.client.binding.signerNpub ||
      event.kind !== template.kind ||
      event.content !== template.content ||
      JSON.stringify(event.tags) !== JSON.stringify(template.tags)
    )
      throw new AppDataError("app_event_signer_mismatch");
    return event;
  }
  hasIntent(key: string): boolean {
    return this.store.writeIntent(this.client.binding, key) !== null;
  }
  async transaction(
    key: string,
    input: JsonRecord,
    prepare: () => Promise<JsonRecord[]>,
  ): Promise<JsonRecord> {
    await this.client.guard();
    const fingerprint = sha256(JSON.stringify(input));
    let saved = this.store.writeIntent(this.client.binding, key);
    if (!saved) {
      const graph = await this.client.request("GET", "/resources/graph");
      if (
        graph.workspace_id !== this.client.binding.workspaceId ||
        graph.app_npub !== this.client.binding.appNpub
      )
        throw new AppDataError("graph_binding_mismatch");
      const ops = await prepare();
      if (ops.length < 1 || ops.length > 100)
        throw new AppDataError("app_transaction_limit");
      const body = JSON.stringify({
        client_mutation_id: randomUUID(),
        expected_access_revision: decimal(graph.access_revision),
        ops,
      });
      await this.client.guard();
      this.store.saveWriteIntent(this.client.binding, key, fingerprint, body);
      saved = this.store.writeIntent(this.client.binding, key)!;
    }
    if (saved.fingerprint !== fingerprint)
      throw new AppDataError("app_write_intent_reused");
    const body = object(JSON.parse(saved.body));
    let result: JsonRecord;
    try {
      result = await this.client.request(
        "POST",
        "/resources/transaction",
        body,
      );
    } catch (error) {
      // This exact error proves a pre-write refusal; unknown transport outcomes retain the original bytes.
      if (
        !(error instanceof AppDataError) ||
        error.status !== 409 ||
        error.code !== "resource_access_conflict"
      )
        throw error;
      const graph = await this.client.request("GET", "/resources/graph");
      if (
        graph.workspace_id !== this.client.binding.workspaceId ||
        graph.app_npub !== this.client.binding.appNpub
      )
        throw new AppDataError("graph_binding_mismatch");
      const replacement = {
        ...body,
        expected_access_revision: decimal(graph.access_revision),
      };
      await this.client.guard();
      this.store.replaceWriteIntent(
        this.client.binding,
        key,
        saved.body,
        JSON.stringify(replacement),
      );
      result = await this.client.request(
        "POST",
        "/resources/transaction",
        replacement,
      );
    }
    if (
      result.status !== "committed" ||
      result.client_mutation_id !== body.client_mutation_id ||
      !Array.isArray(result.results)
    )
      throw new AppDataError("app_transaction_receipt_mismatch");
    return result;
  }
  async message(input: {
    key: string;
    channelId: string;
    threadId?: string;
    body: string;
    mentions?: MessageMention[];
    metadata?: JsonRecord;
    /** Current source + target verification is required for every publication attempt, including receipt replay. */
    authorize: () => Promise<void>;
  }): Promise<JsonRecord> {
    await input.authorize();
    await this.client.guard();
    const mentions = input.mentions ?? [];
    if (
      !input.body.trim() ||
      input.body !== input.body.trim() ||
      input.body.length > 16000 ||
      mentions.length > 32
    )
      throw new AppDataError("invalid_message_body");
    const seen = new Set<string>();
    for (const mention of mentions) {
      if (
        !["person", "agent"].includes(mention.type) ||
        !mention.label ||
        /[\]\r\n]/.test(mention.label) ||
        !input.body.includes(
          `@[${mention.label}](mention:${mention.type}:${mention.npub})`,
        ) ||
        seen.has(`${mention.type}:${mention.npub}`)
      )
        throw new AppDataError("message_mention_mismatch");
      seen.add(`${mention.type}:${mention.npub}`);
    }
    const b = this.client.binding;
    const id = nameUuid(
      `ambulando:autopilot:message:${b.workspaceId}:${b.appNpub}:${b.signerNpub}:${input.key}`,
    );
    const threadId = input.threadId
      ? uuid(input.threadId)
      : nameUuid(
          `ambulando:autopilot:thread:${b.workspaceId}:${b.appNpub}:${b.signerNpub}:${input.key}`,
        );
    return this.transaction(
      `message:${input.key}`,
      {
        id,
        channelId: input.channelId,
        threadId,
        body: input.body,
        mentions,
        metadata: input.metadata ?? {},
      },
      async () => {
        const channel = await this.client.row(
          "channels",
          uuid(input.channelId),
        );
        if (channel.deleted_at != null)
          throw new AppDataError("message_channel_unavailable");
        const thread = input.threadId
          ? await this.client.row("threads", threadId)
          : null;
        if (
          thread &&
          (thread.container_id !== input.channelId || thread.deleted_at != null)
        )
          throw new AppDataError("message_thread_mismatch");
        const template: EventTemplate = {
          kind: 33358,
          created_at: Math.floor(Date.now() / 1000),
          content: input.body,
          tags: [
            ["protocol", "flightdeck_pg_message_instruction"],
            ["workspace_id", b.workspaceId],
            ["app_npub", b.appNpub],
            ["record_id", id],
            ["channel_id", input.channelId],
            ["thread_id", threadId],
            ["body_sha256", sha256(input.body)],
          ],
        };
        const event = await this.signEvent(template);
        await this.client.guard();
        if (
          !verifyEvent(event) ||
          nip19.npubEncode(event.pubkey) !== b.signerNpub ||
          event.kind !== template.kind ||
          event.content !== template.content ||
          JSON.stringify(event.tags) !== JSON.stringify(template.tags)
        )
          throw new AppDataError("message_signer_mismatch");
        const ops: JsonRecord[] = [];
        if (!thread)
          ops.push(
            rowOperation(
              "threads",
              threadId,
              { source_message_id: id, metadata_json: "{}" },
              input.channelId,
            ),
          );
        ops.push(
          rowOperation(
            "messages",
            id,
            {
              thread_id: threadId,
              thread_source_message_id: thread?.source_message_id ?? id,
              body: input.body,
              client_request_id: input.key,
              instruction_event_json: JSON.stringify(event),
              metadata_json: JSON.stringify({ ...input.metadata, mentions }),
            },
            input.channelId,
          ),
        );
        ops.push(
          rowOperation(
            "message_signatures",
            nameUuid(`ambulando:autopilot:signature:${event.id}`),
            {
              message_id: id,
              message_row_version: "1",
              event_id: event.id,
              signer_pubkey: event.pubkey,
              signature_hex: event.sig,
              event_kind: event.kind,
              signed_at_seconds: String(event.created_at),
              body_sha256: sha256(input.body),
              signed_workspace_id: b.workspaceId,
              signed_channel_id: input.channelId,
              signed_thread_id: threadId,
            },
            input.channelId,
          ),
        );
        if (mentions.length) {
          const directory = await this.client.authority();
          for (const mention of mentions) {
            const matches = directory.filter(
              (actor) =>
                actor.npub === mention.npub &&
                (actor.kind === "agent") === (mention.type === "agent"),
            );
            if (matches.length !== 1)
              throw new AppDataError("message_recipient_unavailable");
            ops.push(
              rowOperation(
                "message_mentions",
                nameUuid(
                  `ambulando:autopilot:mention:${event.id}:${mention.type}:${mention.npub}`,
                ),
                {
                  message_id: id,
                  mentioned_actor_id: matches[0]!.actor_id,
                  mentioned_npub: mention.npub,
                  mention_kind: mention.type,
                  label: mention.label,
                  metadata_json: JSON.stringify({
                    source_event_id: event.id,
                    source_row_version: "1",
                    body_sha256: sha256(input.body),
                    source_author_npub: b.signerNpub,
                  }),
                },
                input.channelId,
              ),
            );
          }
        }
        return ops;
      },
    );
  }
}
