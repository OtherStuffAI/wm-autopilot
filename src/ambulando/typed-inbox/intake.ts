import type { AgentType } from "../../agent-types";
import { AppDataError, bindingKey, decimal } from "../../app-data/client";
import type { SessionDispatchService } from "../../session-dispatch/session-dispatch-service";
import type { SessionDispatchStore } from "../../session-dispatch/session-dispatch-store";
import type { AmbulandoConsumerStore, Admission } from "../consumer-store";
import type { VerifiedMessageSource } from "../message-source";
import type { InboxCaptureContext } from "../personal-inbox";
import type { TypedInboxData } from "./data";
import type { TypedInboxProducer } from "./producer";

/** Locates one owner message; `intake` selects assignment admission (no mention) over mention admission. */
export type TypedInboxSourceRef = Pick<
  VerifiedMessageSource,
  "messageId" | "channelId" | "threadId" | "rowVersion" | "intake"
>;

/** A re-verified source must be the exact message the work was admitted for. */
export function sameSource(
  a: VerifiedMessageSource,
  b: VerifiedMessageSource,
): boolean {
  return (
    a.eventId === b.eventId &&
    a.messageId === b.messageId &&
    a.channelId === b.channelId &&
    a.threadId === b.threadId &&
    a.rowVersion === b.rowVersion &&
    a.authorNpub === b.authorNpub &&
    a.recipientNpub === b.recipientNpub &&
    a.bodySha256 === b.bodySha256
  );
}

export interface TypedInboxLocalProfile {
  profileId: string;
  agentNpub: string;
  managerNpub: string;
  enabled: boolean;
  agentType: AgentType;
  directory: string;
  canInstruct: (npub: string) => boolean;
}

export interface TypedInboxIntakeDeps {
  producer: TypedInboxProducer;
  data: TypedInboxData;
  store: AmbulandoConsumerStore;
  sessions: SessionDispatchService;
  dispatches: SessionDispatchStore;
  subscriptionId: string;
  local: () => TypedInboxLocalProfile | null;
  /** Re-fetches the owner's message and re-verifies its original kind-33358 signature under current access. */
  verifySource: (ref: TypedInboxSourceRef) => Promise<VerifiedMessageSource>;
}

/** Outcome of offering a mention to the typed Inbox intake. `handled:false` leaves ordinary chat untouched. */
export interface TypedInboxIntakeResult {
  handled: boolean;
  outcome:
    | "not_inbox_channel"
    | "refused"
    | "not_installed"
    | "no_active_capture"
    | "admitted"
    | "already_admitted";
  code?: string;
}

/** The server answered that this work is stale or no longer authorized: write nothing, drop the admission. */
const FENCED_CODES = new Set([
  "typed_inbox_grants_invalid",
  "inbox_cos_assignment_mismatch",
  "inbox_runtime_pinned_elsewhere",
  "inbox_assignment_or_source_stale",
  "message_source_invalid",
  "runtime_instructor_denied",
]);

function isFenced(error: unknown): boolean {
  return (
    error instanceof AppDataError &&
    (FENCED_CODES.has(error.code) || error.status === 404)
  );
}

export function typedInboxIntentKey(
  ctx: InboxCaptureContext,
): string {
  return `inbox:${ctx.captureItemId}:${ctx.processingGeneration}:${ctx.assignmentRevision}:${ctx.assignedCosActorId}`;
}

/**
 * Durable typed Inbox intake: admission, claim, supervised preparation session, publication and recovery.
 * The flow mirrors the core Inbox consumer but reads and writes only the typed producer tables, never posts a
 * message, and treats a typed-channel mention as an Inbox capture only after proving the exact channel authority.
 */
export class TypedInboxIntake {
  constructor(private readonly deps: TypedInboxIntakeDeps) {}

  private get binding() {
    return this.deps.data.client.binding;
  }

  /**
   * Whether this agent is the one the live grants assign to the channel. A channel this agent merely cannot see, or is not
   * assigned to, is simply not served; any other failure is reported to the caller.
   */
  async serves(channelId: string): Promise<boolean> {
    try {
      return (await this.deps.producer.authority(channelId)) !== null;
    } catch (error) {
      if (
        error instanceof AppDataError &&
        (error.status === 404 ||
          ["typed_inbox_grants_invalid", "typed_inbox_grants_unverifiable"].includes(error.code))
      )
        return false;
      throw error;
    }
  }

  /** Offers one verified owner message. Never throws for refusals: the caller suppresses ordinary chat on handled. */
  async offer(source: VerifiedMessageSource): Promise<TypedInboxIntakeResult> {
    const { producer, data, store } = this.deps;
    let authority;
    try {
      authority = await producer.authority(source.channelId);
    } catch (error) {
      return {
        handled: true,
        outcome: "refused",
        code: error instanceof AppDataError ? error.code : "typed_inbox_failed",
      };
    }
    if (!authority) return { handled: false, outcome: "not_inbox_channel" };
    if (authority.ownerNpub !== source.authorNpub)
      return { handled: false, outcome: "not_inbox_channel" };
    const local = this.deps.local();
    if (!local?.enabled || !local.canInstruct(source.authorNpub))
      return { handled: true, outcome: "refused", code: "runtime_instructor_denied" };
    const availability = await data.availability();
    if (!availability.ready)
      return { handled: true, outcome: "not_installed", code: availability.reason };
    // The owner's capture message is sent before the owner's capture row exists, so a mention can be seen first. Remember
    // the verified Inbox channel now, otherwise recovery would never find the capture that is written a moment later.
    store.saveTypedTarget(this.binding, this.deps.subscriptionId);
    let ctx: InboxCaptureContext | null;
    try {
      ctx = await producer.resolveCaptureContext(source);
    } catch (error) {
      if (isFenced(error))
        return {
          handled: true,
          outcome: "refused",
          code: (error as AppDataError).code,
        };
      throw error;
    }
    if (!ctx) return { handled: true, outcome: "no_active_capture" };
    const admitted = store.admitRecovered(
      this.binding,
      typedInboxIntentKey(ctx),
      source,
    );
    return { handled: true, outcome: admitted ? "admitted" : "already_admitted" };
  }

  /**
   * Restart/reconnect recovery: re-admits active captures with no ready preparation under the current assignment,
   * after re-verifying each owner-signed source. A failed or lease-lapsed attempt gets a fresh recovery intent.
   */
  async recover(channelId: string, nowMs = Date.now()): Promise<number> {
    const { producer, store } = this.deps;
    const availability = await this.deps.data.availability();
    if (!availability.ready) return 0;
    const unclaimed = await producer.findUnclaimedCaptures(channelId, nowMs);
    let admitted = 0;
    for (const { item, stale } of unclaimed) {
      if (typeof item.source_message_id !== "string") continue;
      const ref = {
        messageId: item.source_message_id,
        channelId,
        threadId: String(item.source_thread_id),
        rowVersion: decimal(item.source_row_version),
      };
      let source: VerifiedMessageSource;
      try {
        // A capture made before this agent was assigned has no mention of it: the owner's live assignment admits it.
        source = await this.deps
          .verifySource(ref)
          .catch((error) => {
            if (!isFenced(error)) throw error;
            return this.deps.verifySource({ ...ref, intake: "inbox_assignment" });
          });
      } catch (error) {
        if (isFenced(error)) continue;
        throw error;
      }
      let ctx: InboxCaptureContext | null;
      try {
        ctx = await producer.resolveCaptureContext(source);
      } catch (error) {
        if (isFenced(error)) continue;
        throw error;
      }
      if (!ctx) continue;
      const base = typedInboxIntentKey(ctx);
      const key = stale ? `${base}:recovery:${decimal(stale.row_version)}` : base;
      store.saveTypedTarget(this.binding, this.deps.subscriptionId);
      if (store.admitRecovered(this.binding, key, source)) admitted++;
    }
    return admitted;
  }

  /** Advances every durable admission one step. Transient errors leave state intact for the next tick. */
  async drain(): Promise<void> {
    let failure: unknown = null;
    for (const admission of this.deps.store.pending(this.binding)) {
      try {
        await this.execute(admission);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  private transition(
    admission: Admission,
    from: Admission["state"],
    to: Admission["state"],
    sessionId: string | null = null,
  ): void {
    this.deps.store.transition(
      this.binding,
      admission.intentKey,
      from,
      to,
      sessionId,
    );
  }

  private dispatchFor(intentKey: string) {
    const key = bindingKey(this.binding);
    const matches = this.deps.dispatches
      .list()
      .filter(
        (record) =>
          record.reportingContext.ambulandoIntentKey === intentKey &&
          record.reportingContext.ambulandoBindingKey === key,
      );
    if (matches.length > 1)
      throw new AppDataError("duplicate_dispatch_evidence");
    return matches[0] ?? null;
  }

  private async execute(admission: Admission): Promise<void> {
    await this.deps.data.client.guard();
    try {
      if (admission.state === "pending") await this.submit(admission);
      else await this.reconcile(admission);
    } catch (error) {
      if (isFenced(error)) {
        this.deps.store.transition(
          this.binding,
          admission.intentKey,
          this.deps.store.get(this.binding, admission.intentKey)!.state,
          "revoked",
        );
        return;
      }
      throw error;
    }
  }

  private async submit(admission: Admission): Promise<void> {
    const { producer, data } = this.deps;
    const availability = await data.availability();
    if (!availability.ready) return;
    const source = await this.deps.verifySource(admission.source);
    if (!sameSource(source, admission.source))
      throw new AppDataError("message_source_invalid");
    const ctx = await producer.resolveCaptureContext(source);
    if (!ctx || typedInboxIntentKey(ctx) !== admission.intentKey.split(":recovery:")[0])
      throw new AppDataError("inbox_assignment_or_source_stale");
    const local = this.deps.local();
    if (!local?.enabled || !local.canInstruct(source.authorNpub))
      throw new AppDataError("runtime_instructor_denied");
    this.transition(admission, "pending", "submitting");
    const claimed = await producer.claimPreparation(
      ctx,
      source,
      admission.intentKey,
    ).catch((error) => {
      this.transition({ ...admission, state: "submitting" }, "submitting", "pending");
      throw error;
    });
    if (claimed.outcome === "already_ready") {
      this.transition({ ...admission, state: "submitting" }, "submitting", "completed", `already-ready:${claimed.preparationId}`);
      return;
    }
    if (claimed.outcome === "already_claimed") {
      // Another live attempt holds the lease: wait for it (or its expiry) without a duplicate worker.
      this.transition({ ...admission, state: "submitting" }, "submitting", "pending");
      return;
    }
    const prior = this.dispatchFor(admission.intentKey);
    if (prior) {
      this.transition({ ...admission, state: "submitting" }, "submitting", "accepted", prior.workerSessionId);
      return;
    }
    const binding = this.binding;
    const record = await this.deps.sessions.createForApp(
      {
        agent: local.agentType,
        directory: local.directory,
        name: "Personal Inbox preparation",
        prompt: producer.buildPreparationPrompt(ctx, source),
        reportingContext: {
          ambulandoIntentKey: admission.intentKey,
          ambulandoBindingKey: bindingKey(binding),
          source,
          workspaceId: binding.workspaceId,
          channelId: source.channelId,
          threadId: source.threadId,
          completionMode: "structured_inbox_proposal",
          inboxContext: ctx,
        },
      },
      async () => {
        const current = this.deps.local();
        if (!current?.enabled || current.profileId !== local.profileId)
          throw new AppDataError("runtime_profile_changed");
        return {
          ownerNpub: current.managerNpub,
          metadata: {
            agentChatAgentId: current.profileId,
            agentChatBotNpub: current.agentNpub,
            flightdeckAgentNpub: current.agentNpub,
            flightdeckSubscriptionId: this.deps.subscriptionId,
            flightdeckBackendConnectionId: binding.connectionId,
            flightdeckTowerServiceNpub: binding.serviceNpub,
            flightdeckWorkspaceId: binding.workspaceId,
            flightdeckChannelId: source.channelId,
            flightdeckThreadId: source.threadId,
            ambulandoIntentKey: admission.intentKey,
            bindingType: "thread",
            bindingId: source.threadId,
            goal: "Prepare a validated structured Personal Inbox proposal without executing proposed work",
            nextAction: "reflect",
          },
        };
      },
    );
    this.transition({ ...admission, state: "submitting" }, "submitting", "accepted", record.workerSessionId);
  }

  private async reconcile(admission: Admission): Promise<void> {
    const { producer } = this.deps;
    if (admission.sessionId?.startsWith("already-ready:")) {
      this.transition(admission, admission.state, "completed");
      return;
    }
    const record = this.dispatchFor(admission.intentKey);
    if (!record) {
      // Crashed between claim and session creation: the claim lease is ours, so resubmit.
      this.transition(admission, admission.state, "pending");
      return;
    }
    const source = await this.deps.verifySource(admission.source);
    if (!sameSource(source, admission.source))
      throw new AppDataError("message_source_invalid");
    const ctx = record.reportingContext.inboxContext as InboxCaptureContext;
    const fail = async (code: string, message: string) => {
      await producer.markPreparationFailed(ctx, source, admission.intentKey, code, message);
      this.transition(admission, admission.state, "failed");
    };
    if (record.state === "failed")
      return fail("agent_execution_failed", "Preparation session failed to start.");
    if (!record.terminalStatus) return;
    const output = record.terminalMessage?.trim();
    if (record.terminalStatus !== "completed" || !output)
      return fail(
        "agent_execution_failed",
        "Preparation session ended without a structured proposal.",
      );
    try {
      producer.validateOutput(ctx, output);
    } catch (error) {
      return fail(
        error instanceof AppDataError ? error.code : "invalid_structured_proposal",
        "Proposal validation failed; raw output withheld.",
      );
    }
    try {
      await producer.publishProposalAndVerify(ctx, source, output, admission.intentKey);
    } catch (error) {
      // 409: the preparation row moved under another attempt, so this one is superseded. Other 4xx: the server
      // rejects this exact proposal permanently, so retrying cannot help.
      if (error instanceof AppDataError && error.status === 409)
        throw new AppDataError("inbox_assignment_or_source_stale");
      if (error instanceof AppDataError && (error.status === 400 || error.status === 422))
        return fail("proposal_rejected", "The server rejected the proposal.");
      throw error;
    }
    this.transition(admission, admission.state, "completed", record.workerSessionId);
  }
}
