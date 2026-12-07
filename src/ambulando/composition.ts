import { AmbulandoCommentaryPublisher } from "./commentary";
import { AmbulandoCommentTools } from "./comment-tools";
import { AppDataObjects } from "../app-data/objects";
import { AmbulandoDocumentTools } from "./document-tools";
import { AmbulandoFileTools } from "./file-tools";
import { verifyEvent, type Event, type EventTemplate } from "nostr-tools";
import {
  AppDataClient,
  AppDataError,
  type AppDataSigner,
  type AppRuntimeBinding,
} from "../app-data/client";
import type { AgentType } from "../agent-types";
import type { SessionDispatchService } from "../session-dispatch/session-dispatch-service";
import type {
  SessionDispatchStore,
  SessionDispatch,
} from "../session-dispatch/session-dispatch-store";
import { AmbulandoConsumerStore } from "./consumer-store";
import { AmbulandoWriter } from "./writer";
import {
  AmbulandoRuntimeAuthority,
  type LocalRuntimeAuthority,
} from "./runtime-authority";
import { AmbulandoMessageConsumer } from "./message-consumer";
import { AmbulandoSessionDispatch } from "./session-dispatch";
import { AmbulandoActivityPublisher, type ActivityWitness } from "./activity";
import { AmbulandoTaskTools } from "./task-tools";
import { AmbulandoNotificationProducer } from "./notification-producer";
import { AmbulandoPersonalInboxProducer } from "./personal-inbox";
import type { VerifiedMessageSource } from "./message-source";

export interface AmbulandoRuntimeOptions {
  binding: AppRuntimeBinding;
  currentBinding: () =>
    | AppRuntimeBinding
    | null
    | Promise<AppRuntimeBinding | null>;
  /** Current local capability broker identity; no key or owner-signed token is accepted here. */
  signer: AppDataSigner & {
    signNostrEvent(template: EventTemplate): Promise<Record<string, unknown>>;
  };
  rosterId: string;
  local: () => LocalRuntimeAuthority & {
    agentType: AgentType;
    directory: string;
  };
  databasePath: string;
  subscriptionId?: string;
  sessions: SessionDispatchService;
  dispatches: SessionDispatchStore;
  witness: (record: SessionDispatch) => Promise<ActivityWitness | null>;
  fetchImpl?: typeof fetch;
}
/** Fully constructed fresh-only runtime. The host owns scheduling, approved configuration and lifecycle activation. */
export class AmbulandoRuntime {
  readonly client: AppDataClient;
  readonly store: AmbulandoConsumerStore;
  readonly authority: AmbulandoRuntimeAuthority;
  readonly writer: AmbulandoWriter;
  readonly consumer: AmbulandoMessageConsumer;
  readonly notifications: AmbulandoNotificationProducer;
  readonly personalInbox: AmbulandoPersonalInboxProducer;
  readonly tasks: AmbulandoTaskTools;
  readonly files: AmbulandoFileTools;
  readonly documents: AmbulandoDocumentTools;
  readonly comments: AmbulandoCommentTools;
  readonly activity: AmbulandoActivityPublisher;
  readonly commentary: AmbulandoCommentaryPublisher;
  constructor(options: AmbulandoRuntimeOptions) {
    this.client = new AppDataClient(
      options.binding,
      options.signer,
      options.currentBinding,
      options.fetchImpl,
    );
    this.store = new AmbulandoConsumerStore(options.databasePath);
    const sign = async (template: EventTemplate): Promise<Event> => {
      await this.client.guard();
      const value = await options.signer.signNostrEvent(template);
      await this.client.guard();
      const event = value as unknown as Event;
      if (!verifyEvent(event))
        throw new AppDataError("runtime_event_signature_invalid");
      return event;
    };
    this.writer = new AmbulandoWriter(this.client, this.store, sign);
    this.authority = new AmbulandoRuntimeAuthority(
      this.client,
      options.local,
      options.rosterId,
    );
    const verifySource = (source: VerifiedMessageSource) =>
      this.consumer.verifyRetained(source);
    // Only the enrolled Inbox channel; the authority still requires it to hold this roster's producer.
    const verifyAssigned = async (sourceMessageId: string) => {
      const channelId = options.binding.channelId;
      if (!channelId) throw new AppDataError("message_source_invalid");
      const source = await this.personalInbox.assignedCaptureSource(
        channelId,
        sourceMessageId,
      );
      await this.authority.authorizeSource(source);
      return source;
    };
    const activity = (this.activity = new AmbulandoActivityPublisher(
      this.writer,
      this.authority,
      sign,
      options.witness,
      verifySource,
    ));
    this.commentary = new AmbulandoCommentaryPublisher(
      this.writer,
      this.store,
      this.authority,
      verifySource,
    );
    this.personalInbox = new AmbulandoPersonalInboxProducer(
      this.client,
      this.writer,
    );
    const dispatch = new AmbulandoSessionDispatch(
      this.client,
      this.authority,
      options.sessions,
      options.dispatches,
      options.local,
      verifySource,
      this.writer,
      activity,
      options.subscriptionId,
      this.personalInbox,
    );
    this.notifications = new AmbulandoNotificationProducer(
      this.client,
      this.writer,
      async (channel) => {
        const { producer } = await this.authority.binding();
        if (channel && producer.parent_resource_id !== channel)
          throw new AppDataError("runtime_notification_channel_mismatch");
      },
    );
    this.consumer = new AmbulandoMessageConsumer(
      this.client,
      this.store,
      this.authority,
      dispatch,
      (id) => this.notifications.onMention(id),
      (table, id) =>
        table === "tasks"
          ? this.notifications.onTask(id)
          : this.notifications.onComment(
              table as import("./comment-tools").CommentTable,
              id,
            ),
      async () => {
        if (!options.binding.channelId) return;
        await this.personalInbox.recoverUnclaimedCaptures(
          options.binding.channelId,
          (mentionId) => this.consumer.verify(mentionId),
          (intentKey, source) =>
            this.store.admitRecovered(this.client.binding, intentKey, source),
          verifyAssigned,
        );
      },
      (source) => verifyAssigned(source.messageId),
    );
    const authorizeTool = async (channel?: string) => {
      const { producer } = await this.authority.binding();
      if (channel && producer.parent_resource_id !== channel)
        throw new AppDataError("runtime_tool_channel_mismatch");
    };
    this.tasks = new AmbulandoTaskTools(this.writer, authorizeTool);
    this.comments = new AmbulandoCommentTools(this.writer, authorizeTool);
    const objects = new AppDataObjects(
      options.binding,
      options.signer,
      () => this.client.guard(),
      options.fetchImpl,
    );
    this.files = new AmbulandoFileTools(this.writer, objects, authorizeTool);
    this.documents = new AmbulandoDocumentTools(
      this.writer,
      objects,
      authorizeTool,
    );
  }
  pollOnce(): Promise<void> {
    return this.consumer.pollOnce();
  }
  close(): void {
    this.store.close();
  }
}
