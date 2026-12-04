import type { SessionDispatch } from "../session-dispatch/session-dispatch-store";
import { AppDataError, decimal } from "../app-data/client";
import type { AmbulandoConsumerStore } from "./consumer-store";
import type { AmbulandoRuntimeAuthority } from "./runtime-authority";
import { AmbulandoWriter, rowOperation } from "./writer";
import { nameUuid } from "./stable-id";
import { sha256, type VerifiedMessageSource } from "./message-source";

/** Actual tool boundaries. The atomic parent CAS makes IH sequences contiguous in COMMIT order, never reservation order. */
export class AmbulandoCommentaryPublisher {
  constructor(
    private readonly writer: AmbulandoWriter,
    private readonly store: AmbulandoConsumerStore,
    private readonly authority: AmbulandoRuntimeAuthority,
    private readonly verifySource: (
      source: VerifiedMessageSource,
    ) => Promise<void>,
  ) {}
  async tool(
    record: SessionDispatch,
    source: VerifiedMessageSource,
    key: string,
    tool: string,
    status: "started" | "completed" | "failed",
  ): Promise<void> {
    const b = this.writer.client.binding,
      activityId = nameUuid(
        `ambulando:autopilot:activity:${b.workspaceId}:${record.dispatchId}`,
      );
    const eventKey = `${record.dispatchId}:${key}:${status}`,
      id = nameUuid(
        `ambulando:autopilot:commentary:${b.workspaceId}:${eventKey}`,
      ),
      input = { activityId, key, tool, status };
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.verifySource(source);
      const { roster, producer, actorId } = await this.authority.binding();
      if (producer.parent_resource_id !== source.channelId)
        throw new AppDataError("commentary_channel_binding_mismatch");
      let intent = this.store.commentaryIntent(b, eventKey);
      if (intent && !this.writer.hasIntent(intent)) {
        this.store.clearCommentaryIntent(b, eventKey, intent);
        intent = null;
      }
      try {
        if (intent) {
          await this.writer.transaction(intent, input, async () => {
            throw new AppDataError("commentary_frozen_intent_missing");
          });
          return;
        }
        const parent = await this.writer.client.row(
          "agent_activities",
          activityId,
        );
        if (
          parent.created_by_actor_id !== actorId ||
          parent.updated_by_actor_id !== actorId ||
          parent.activity_id !== record.dispatchId
        )
          throw new AppDataError("commentary_parent_provenance_invalid");
        const sequence = (
            BigInt(decimal(parent.commentary_head_seq)) + 1n
          ).toString(),
          body = `${tool.replaceAll("_", " ")}: ${status}`;
        intent = `commentary:${eventKey}:${decimal(parent.row_version)}`;
        this.store.pinCommentaryIntent(b, eventKey, intent);
        const content = JSON.stringify([
          "ambulando-agent-commentary-v1",
          b.workspaceId,
          b.appNpub,
          roster.connection_id,
          roster.id,
          producer.id,
          decimal(producer.revision),
          source.channelId,
          source.threadId,
          source.messageId,
          source.eventId,
          activityId,
          record.dispatchId,
          record.workerSessionId,
          id,
          sequence,
          "tool",
          status,
          tool,
          sha256(body),
        ]);
        await this.writer.transaction(intent, input, async () => {
          const event = await this.writer.sign({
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
              ["purpose", "ambulando_agent_commentary_v1"],
            ],
          });
          return [
            rowOperation(
              "agent_activities",
              activityId,
              { commentary_head_seq: sequence },
              undefined,
              decimal(parent.row_version),
            ),
            rowOperation(
              "agent_activity_commentary",
              id,
              {
                activity_id: activityId,
                body,
                sequence,
                metadata_json: JSON.stringify({ runtime_event: event }),
              },
              String(producer.id),
            ),
          ];
        });
        return;
      } catch (error) {
        // Only a definitive CAS refusal permits a different ordering attempt. Unknown outcomes retain exact bytes.
        if (
          !(error instanceof AppDataError) ||
          error.status !== 409 ||
          error.code !== "row_conflict" ||
          !intent
        )
          throw error;
        this.store.clearCommentaryIntent(b, eventKey, intent);
        if (attempt === 2) throw error;
      }
    }
  }
}
