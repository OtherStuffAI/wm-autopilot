import { AMBULANDO_OPERATING_BOOTSTRAP } from "../agent-chat/ambulando-operating-bootstrap";
import type { AgentType } from "../agent-types";
import type { SessionDispatchService } from "../session-dispatch/session-dispatch-service";
import type { SessionDispatchStore } from "../session-dispatch/session-dispatch-store";
import { AppDataClient, AppDataError, bindingKey } from "../app-data/client";
import type { VerifiedMessageSource } from "./message-source";
import type {
  AmbulandoRuntimeAuthority,
  LocalRuntimeAuthority,
} from "./runtime-authority";
import { AmbulandoActivityPublisher } from "./activity";
import { AmbulandoWriter } from "./writer";
import {
  AmbulandoPersonalInboxProducer,
  type InboxCaptureContext,
} from "./personal-inbox";

/** Reuses the production supervised dispatch record and prompt queue; model/provider execution is never inferred. */
export class AmbulandoSessionDispatch {
  constructor(
    private readonly client: AppDataClient,
    private readonly authority: AmbulandoRuntimeAuthority,
    private readonly service: SessionDispatchService,
    private readonly records: SessionDispatchStore,
    private readonly local: () => LocalRuntimeAuthority & {
      agentType: AgentType;
      directory: string;
    },
    private readonly verifySource: (
      source: VerifiedMessageSource,
    ) => Promise<void>,
    private readonly writer: AmbulandoWriter,
    private readonly activity?: AmbulandoActivityPublisher,
    private readonly subscriptionId?: string,
    private readonly personalInbox?: AmbulandoPersonalInboxProducer,
  ) {}
  private matches(intentKey: string) {
    const key = bindingKey(this.client.binding);
    return this.records
      .list()
      .filter(
        (record) =>
          record.reportingContext.ambulandoIntentKey === intentKey &&
          record.reportingContext.ambulandoBindingKey === key,
      );
  }
  async submit(
    intentKey: string,
    source: VerifiedMessageSource,
  ): Promise<{ sessionId: string }> {
    await this.verifySource(source);
    await this.client.guard();
    const prior = this.matches(intentKey);
    if (prior.length > 1) throw new AppDataError("duplicate_dispatch_evidence");
    if (prior.length) return { sessionId: prior[0]!.workerSessionId };
    const profile = this.local();
    const binding = this.client.binding;
    const inboxContext = this.personalInbox
      ? await this.personalInbox.resolveCaptureContext(source)
      : null;
    if (inboxContext && this.personalInbox) {
      const claimed = await this.personalInbox.claimPreparation(
        inboxContext,
        intentKey,
      );
      if (claimed.outcome === "already_ready") {
        return { sessionId: `already-ready:${claimed.preparationId}` };
      }
      if (claimed.outcome === "already_claimed") {
        throw new AppDataError("inbox_preparation_lease_held");
      }
    }
    const prompt =
      inboxContext && this.personalInbox
        ? this.personalInbox.buildPreparationPrompt(inboxContext, source)
        : `${AMBULANDO_OPERATING_BOOTSTRAP}\n\n${source.body}`;
    const record = await this.service.createForApp(
      {
        agent: profile.agentType,
        directory: profile.directory,
        name: inboxContext
          ? "Personal Inbox preparation"
          : "Ambulando agent work",
        prompt,
        reportingContext: {
          ambulandoIntentKey: intentKey,
          ambulandoBindingKey: bindingKey(binding),
          source,
          workspaceId: binding.workspaceId,
          channelId: source.channelId,
          threadId: source.threadId,
          completionMode: inboxContext
            ? "structured_inbox_proposal"
            : "chat_reply",
          ...(inboxContext ? { inboxContext } : {}),
        },
      },
      async () => {
        await this.verifySource(source);
        await this.client.guard();
        const current = this.local();
        if (
          !current.enabled ||
          current.profileId !== profile.profileId ||
          current.agentNpub !== binding.signerNpub
        )
          throw new AppDataError("runtime_profile_changed");
        return {
          ownerNpub: current.managerNpub,
          metadata: {
            agentChatAgentId: current.profileId,
            agentChatBotNpub: current.agentNpub,
            flightdeckAgentNpub: current.agentNpub,
            flightdeckSubscriptionId: this.subscriptionId,
            flightdeckBackendConnectionId: binding.connectionId,
            flightdeckTowerServiceNpub: binding.serviceNpub,
            flightdeckWorkspaceId: binding.workspaceId,
            flightdeckChannelId: source.channelId,
            flightdeckThreadId: source.threadId,
            ambulandoFreshBinding: { ...binding },
            ambulandoIntentKey: intentKey,
            bindingType: "thread",
            bindingId: source.threadId,
            goal: inboxContext
              ? "Prepare a validated structured Personal Inbox proposal without executing proposed work"
              : "Respond to the verified Ambulando source in its current thread",
            nextAction: "reflect",
          },
        };
      },
    );
    await this.activity?.publish(record, source);
    return { sessionId: record.workerSessionId };
  }
  async reconcile(
    intentKey: string,
  ): Promise<{ state: "accepted" | "completed"; sessionId: string } | null> {
    await this.client.guard();
    const matches = this.matches(intentKey);
    if (matches.length > 1)
      throw new AppDataError("duplicate_dispatch_evidence");
    const record = matches[0];
    if (!record) return null;
    if (record.state === "failed")
      throw new AppDataError("agent_execution_failed");
    const source = record.reportingContext.source as VerifiedMessageSource;
    const completionMode = String(
      record.reportingContext.completionMode ?? "chat_reply",
    );
    const inboxContext = record.reportingContext.inboxContext as
      | InboxCaptureContext
      | undefined;
    await this.activity?.publish(record, source);
    if (!record.terminalStatus)
      return { state: "accepted", sessionId: record.workerSessionId };
    if (
      record.terminalStatus !== "completed" ||
      !record.terminalMessage?.trim()
    ) {
      if (
        completionMode === "structured_inbox_proposal" &&
        inboxContext &&
        this.personalInbox
      ) {
        await this.personalInbox
          .markPreparationFailed(
            inboxContext,
            intentKey,
            "agent_execution_failed",
            "Preparation session ended without a structured proposal.",
          )
          .catch(() => {});
      }
      throw new AppDataError("agent_execution_failed");
    }
    await this.verifySource(source);
    if (completionMode === "structured_inbox_proposal") {
      if (!inboxContext || !this.personalInbox) {
        throw new AppDataError("inbox_producer_unavailable");
      }
      try {
        await this.personalInbox.publishProposalAndVerify(
          inboxContext,
          source,
          record.terminalMessage.trim(),
          intentKey,
          this.verifySource,
        );
      } catch (error) {
        const code =
          error instanceof AppDataError ? error.code : "proposal_publish_failed";
        await this.personalInbox
          .markPreparationFailed(
            inboxContext,
            intentKey,
            code,
            "Proposal validation or persistence failed; raw output withheld from chat.",
          )
          .catch(() => {});
        throw new AppDataError("agent_execution_failed");
      }
      return { state: "completed", sessionId: record.workerSessionId };
    }
    await this.writer.message({
      key: `dispatch:${record.dispatchId}`,
      channelId: source.channelId,
      threadId: source.threadId,
      body: record.terminalMessage.trim(),
      metadata: {
        source: "autopilot_session",
        session_id: record.workerSessionId,
        source_message_ids: [source.messageId],
      },
      authorize: async () => {
        await this.verifySource(source);
      },
    });
    return { state: "completed", sessionId: record.workerSessionId };
  }
}
