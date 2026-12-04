import {
  nip19,
  verifyEvent,
  type Event,
  type EventTemplate,
} from "nostr-tools";
import type { SessionDispatch } from "../session-dispatch/session-dispatch-store";
import { AppDataError, decimal, type JsonRecord } from "../app-data/client";
import type { AmbulandoRuntimeAuthority } from "./runtime-authority";
import { AmbulandoWriter, rowOperation } from "./writer";
import { nameUuid } from "./stable-id";
import { sha256, type VerifiedMessageSource } from "./message-source";

export interface ActivityWitness {
  sessionId: string;
  owned: boolean;
  state: "queued" | "working" | "waiting";
}
export interface SignedActivityContext {
  workspaceId: string;
  appNpub: string;
  connectionId: string;
  rosterId: string;
  producerResourceId: string;
  channelId: string;
  threadId: string;
  sourceMessageId: string;
  sourceEventId: string;
  activityId: string;
  sessionId: string;
  state: string;
  sequence: string;
  leaseHealth: "live" | "stale";
  validUntil: string;
  bodySha256: string;
  producerResourceRevision: string;
}
export function activityContent(context: SignedActivityContext): string {
  return JSON.stringify([
    "ambulando-agent-activity-v1",
    context.workspaceId,
    context.appNpub,
    context.connectionId,
    context.rosterId,
    context.producerResourceId,
    context.channelId,
    context.threadId,
    context.sourceMessageId,
    context.sourceEventId,
    context.activityId,
    context.sessionId,
    context.state,
    context.sequence,
    context.leaseHealth,
    context.validUntil,
    context.bodySha256,
    context.producerResourceRevision,
  ]);
}
export function verifyActivityEvent(
  event: Event,
  context: SignedActivityContext,
  rowId: string,
  actorNpub: string,
): boolean {
  const content = activityContent(context);
  const expected = {
    protocol: "flightdeck_pg_message_instruction",
    workspace_id: context.workspaceId,
    app_npub: context.appNpub,
    record_id: rowId,
    channel_id: context.channelId,
    thread_id: context.threadId,
    purpose: "ambulando_agent_activity_v1",
    body_sha256: sha256(content),
  };
  if (
    !verifyEvent(event) ||
    event.kind !== 33358 ||
    nip19.npubEncode(event.pubkey) !== actorNpub ||
    event.content !== content
  )
    return false;
  return Object.entries(expected).every(([key, value]) => {
    const tags = event.tags.filter((tag) => tag[0] === key);
    return tags.length === 1 && tags[0]!.length === 2 && tags[0]![1] === value;
  });
}
/** Lifecycle rows are derived only from the durable dispatch and a current owned runtime witness. */
export class AmbulandoActivityPublisher {
  constructor(
    private readonly writer: AmbulandoWriter,
    private readonly authority: AmbulandoRuntimeAuthority,
    private readonly sign: (template: EventTemplate) => Promise<Event>,
    private readonly witness: (
      record: SessionDispatch,
    ) => Promise<ActivityWitness | null>,
    private readonly verifySource: (
      source: VerifiedMessageSource,
    ) => Promise<void>,
  ) {}
  async publish(
    record: SessionDispatch,
    source: VerifiedMessageSource,
    attempt = 0,
  ): Promise<void> {
    await this.verifySource(source);
    const { roster, producer } = await this.authority.binding();
    const client = this.writer.client;
    const b = client.binding;
    if (producer.parent_resource_id !== source.channelId)
      throw new AppDataError("activity_channel_binding_mismatch");
    let state: string;
    let health: "live" | "stale";
    if (record.terminalStatus) {
      state =
        record.terminalStatus === "stopped"
          ? "cancelled"
          : record.terminalStatus;
      health = "stale";
    } else {
      const current = await this.witness(record);
      if (!current?.owned || current.sessionId !== record.workerSessionId)
        throw new AppDataError("activity_runtime_witness_unavailable");
      state = current.state;
      health = "live";
    }
    const id = nameUuid(
      `ambulando:autopilot:activity:${b.workspaceId}:${record.dispatchId}`,
    );
    let previous: JsonRecord | null = null;
    try {
      previous = await client.row("agent_activities", id);
    } catch (error) {
      if (!(error instanceof AppDataError) || error.status !== 404) throw error;
    }
    const sequence = previous
      ? (BigInt(decimal(previous.sequence)) + 1n).toString()
      : "1";
    const body =
      state === "queued"
        ? "Waiting for the agent"
        : state === "working"
          ? "Working on your message"
          : state === "waiting"
            ? "Waiting for the agent response"
            : "";
    const context: SignedActivityContext = {
      workspaceId: b.workspaceId,
      appNpub: b.appNpub,
      connectionId: String(roster.connection_id),
      rosterId: String(roster.id),
      producerResourceId: String(producer.id),
      channelId: source.channelId,
      threadId: source.threadId,
      sourceMessageId: source.messageId,
      sourceEventId: source.eventId,
      activityId: record.dispatchId,
      sessionId: record.workerSessionId,
      state,
      sequence,
      leaseHealth: health,
      validUntil: new Date(
        Date.now() + (health === "live" ? 180_000 : 0),
      ).toISOString(),
      bodySha256: sha256(body),
      producerResourceRevision: decimal(producer.revision),
    };
    const content = activityContent(context);
    const event = await this.sign({
      kind: 33358,
      created_at: Math.floor(Date.now() / 1000),
      content,
      tags: [
        ["protocol", "flightdeck_pg_message_instruction"],
        ["body_sha256", sha256(content)],
        ["workspace_id", b.workspaceId],
        ["app_npub", b.appNpub],
        ["record_id", id],
        ["channel_id", source.channelId],
        ["thread_id", source.threadId],
        ["purpose", "ambulando_agent_activity_v1"],
      ],
    });
    if (!verifyActivityEvent(event, context, id, b.signerNpub))
      throw new AppDataError("activity_signature_invalid");
    try {
      await this.writer.transaction(
        `activity:${record.dispatchId}:${sequence}:${previous?.row_version ?? "0"}`,
        { id, sequence, state },
        async () => [
          rowOperation(
            "agent_activities",
            id,
            {
              thread_id: source.threadId,
              activity_id: record.dispatchId,
              agent_npub: b.signerNpub,
              state,
              body,
              sequence,
              visibility: "user_visible",
              lease_health: health,
              terminal_at: record.terminalStatus
                ? new Date().toISOString()
                : null,
              metadata_json: JSON.stringify({
                runtime_event: event,
                source_event_id: source.eventId,
                source_message_id: source.messageId,
                source_row_version: source.rowVersion,
              }),
            },
            String(producer.id),
            previous ? decimal(previous.row_version) : "0",
          ),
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
      await this.publish(record, source, attempt + 1);
    }
  }
}
