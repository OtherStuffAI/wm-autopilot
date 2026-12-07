import {
  AppDataError,
  decimal,
  type JsonRecord,
} from "../../app-data/client";
import type { VerifiedMessageSource } from "../message-source";
import {
  PERSONAL_INBOX_CONTRACT_VERSION,
  PERSONAL_INBOX_SKILL_VERSION,
  buildInboxPreparationPrompt,
  inboxAttemptId,
  inboxOptionId,
  inboxPreparationId,
  inboxProposalId,
  parseStructuredProposalOutput,
  validatePersonalInboxProposal,
  type InboxCaptureContext,
  type ClaimPreparationResult,
  type ValidatedInboxProposal,
} from "../personal-inbox";
import { typedInboxChannel, verifyTypedInboxGrants } from "./contract";
import type { TypedInboxData, TypedProducerOp } from "./data";

/** Everything the producer needs from the Flight Deck PG routes (channel metadata and its grant bundles). */
export interface TypedInboxBackend {
  channel(channelId: string): Promise<JsonRecord>;
  /** Rejects with the HTTP status when the caller may not read the channel's grants. */
  grants(channelId: string): Promise<unknown[]>;
}

export interface TypedInboxAuthority {
  channelId: string;
  ownerNpub: string;
  ownerActorId: string;
  agentActorId: string;
}

const LEASE_TTL_MS = 10 * 60 * 1000;

/** Tower client failures carry an HTTP status on a plain Error; surface them as typed refusals. */
function backendError(error: unknown): unknown {
  if (error instanceof AppDataError) return error;
  const detail = error as { status?: number; detailCode?: string } | null;
  return typeof detail?.status === "number"
    ? new AppDataError(detail.detailCode ?? "typed_inbox_backend_error", detail.status)
    : error;
}

function isMissing(error: unknown): boolean {
  return error instanceof AppDataError && error.status === 404;
}

/**
 * Personal Inbox producer for a typed workspace. Authority is re-derived from the live channel grants and the
 * owner's server-stamped binding on every claim and publication, so a reassigned, widened or removed channel
 * fences late work. It writes only the producer tables and never a message.
 */
export class TypedInboxProducer {
  constructor(
    private readonly data: TypedInboxData,
    private readonly backend: TypedInboxBackend,
  ) {}

  get agentNpub(): string {
    return this.data.client.binding.signerNpub;
  }

  private get namespace() {
    const b = this.data.client.binding;
    return { workspaceId: b.workspaceId, appNpub: b.appNpub };
  }

  /**
   * Null for any channel that is not an owner's typed Inbox channel (ordinary chat is untouched). For an Inbox
   * channel it either returns verified authority or throws: an unreadable or non-exact grant list refuses.
   */
  async authority(channelId: string): Promise<TypedInboxAuthority | null> {
    let channel: JsonRecord;
    try {
      channel = await this.backend.channel(channelId);
    } catch (error) {
      throw backendError(error);
    }
    if (channel.workspace_id !== this.data.client.binding.workspaceId)
      return null;
    const inbox = typedInboxChannel(channel);
    if (!inbox || inbox.channelId !== channelId) return null;
    let grants: unknown[];
    try {
      grants = await this.backend.grants(channelId);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 403)
        throw new AppDataError("typed_inbox_grants_unverifiable", status);
      throw backendError(error);
    }
    const actors = verifyTypedInboxGrants({
      grants,
      ownerNpub: inbox.ownerNpub,
      agentNpub: this.agentNpub,
    });
    return { channelId, ownerNpub: inbox.ownerNpub, ...actors };
  }

  /** Resolves an owner's root capture message to its active capture for the currently assigned agent. */
  async resolveCaptureContext(
    source: VerifiedMessageSource,
  ): Promise<InboxCaptureContext | null> {
    const authority = await this.authority(source.channelId);
    if (!authority || authority.ownerNpub !== source.authorNpub) return null;
    return this.bind(authority, source);
  }

  /** The owner's single binding, found through the unique `owner_actor_id` index and pinned to this channel. */
  private async bindingsOf(authority: TypedInboxAuthority): Promise<JsonRecord[]> {
    return (
      await this.data.rows("inbox_bindings", [
        { column: "owner_actor_id", op: "eq", value: authority.ownerActorId },
      ])
    ).filter((row) => row.container_id === authority.channelId);
  }

  private async bind(
    authority: TypedInboxAuthority,
    source: VerifiedMessageSource,
  ): Promise<InboxCaptureContext | null> {
    const bindings = await this.bindingsOf(authority);
    if (!bindings.length) return null;
    if (bindings.length !== 1) throw new AppDataError("inbox_binding_ambiguous");
    const binding = bindings[0]!;
    if (
      binding.owner_npub !== authority.ownerNpub ||
      binding.owner_actor_id !== authority.ownerActorId ||
      binding.created_by_actor_id !== authority.ownerActorId ||
      binding.updated_by_actor_id !== authority.ownerActorId ||
      binding.provisioning_state !== "active"
    )
      return null;
    if (
      binding.assigned_cos_npub !== this.agentNpub ||
      binding.assigned_cos_actor_id !== authority.agentActorId
    )
      throw new AppDataError("inbox_cos_assignment_mismatch");
    if (binding.runtime_kind !== "autopilot")
      throw new AppDataError("inbox_runtime_pinned_elsewhere");
    const captures = (
      await this.data.rows("capture_items", [
        { column: "source_message_id", op: "eq", value: source.messageId },
      ])
    ).filter(
      (row) =>
        row.container_id === authority.channelId &&
        row.source_thread_id === source.threadId,
    );
    if (!captures.length) return null;
    const capture = captures[0]!;
    if (
      capture.created_by_actor_id !== authority.ownerActorId ||
      capture.disposition !== "active" ||
      capture.active_selection_id != null ||
      capture.active_handoff_id != null ||
      decimal(capture.source_row_version) !== decimal(source.rowVersion)
    )
      return null;
    return {
      channelId: authority.channelId,
      bindingId: String(binding.id),
      ownerActorId: authority.ownerActorId,
      ownerNpub: authority.ownerNpub,
      assignedCosActorId: authority.agentActorId,
      assignedCosNpub: this.agentNpub,
      assignmentRevision: decimal(binding.assignment_revision),
      captureItemId: String(capture.id),
      processingGeneration: decimal(capture.processing_generation),
      sourceMessageId: source.messageId,
      sourceThreadId: source.threadId,
      sourceRowVersion: decimal(source.rowVersion),
      skillVersion: String(binding.skill_version || PERSONAL_INBOX_SKILL_VERSION),
      contractVersion: Number(
        binding.contract_version || PERSONAL_INBOX_CONTRACT_VERSION,
      ),
    };
  }

  /**
   * Fence used immediately before every write: the live channel grants, binding assignment, and capture
   * generation must still be exactly those the work was claimed under.
   */
  async assertCurrent(
    ctx: InboxCaptureContext,
    source: VerifiedMessageSource,
  ): Promise<void> {
    const live = await this.resolveCaptureContext(source);
    if (
      !live ||
      live.bindingId !== ctx.bindingId ||
      live.assignmentRevision !== ctx.assignmentRevision ||
      live.assignedCosActorId !== ctx.assignedCosActorId ||
      live.captureItemId !== ctx.captureItemId ||
      live.processingGeneration !== ctx.processingGeneration ||
      live.sourceRowVersion !== ctx.sourceRowVersion
    )
      throw new AppDataError("inbox_assignment_or_source_stale");
  }

  buildPreparationPrompt(
    ctx: InboxCaptureContext,
    source: VerifiedMessageSource,
  ): string {
    return buildInboxPreparationPrompt(ctx, source, this.namespace);
  }

  private async preparation(id: string): Promise<JsonRecord | null> {
    try {
      const row = await this.data.client.row("capture_preparations", id);
      return row.deleted_at == null ? row : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private preparationData(
    ctx: InboxCaptureContext,
    fields: JsonRecord,
  ): JsonRecord {
    return {
      capture_item_id: ctx.captureItemId,
      processing_generation: ctx.processingGeneration,
      source_row_version: ctx.sourceRowVersion,
      assignment_revision: ctx.assignmentRevision,
      assigned_producer_actor_id: ctx.assignedCosActorId,
      assigned_producer_npub: ctx.assignedCosNpub,
      runtime_kind: "autopilot",
      ...fields,
    };
  }

  async claimPreparation(
    ctx: InboxCaptureContext,
    source: VerifiedMessageSource,
    operationId: string,
    nowMs = Date.now(),
  ): Promise<ClaimPreparationResult> {
    const attemptOperationId = inboxAttemptId(operationId);
    const prepId = inboxPreparationId(this.namespace, ctx);
    const existing = await this.preparation(prepId);
    if (existing?.status === "ready" && existing.proposal_id)
      return {
        preparationId: prepId,
        outcome: "already_ready",
        alreadyReady: true,
      };
    if (existing?.status === "preparing") {
      const leaseMs = Date.parse(String(existing.lease_expires_at ?? ""));
      if (Number.isFinite(leaseMs) && leaseMs > nowMs) {
        const mine = existing.attempt_operation_id === attemptOperationId;
        return {
          preparationId: prepId,
          outcome: mine ? "claimed" : "already_claimed",
          alreadyReady: false,
          holderOperationId: String(existing.attempt_operation_id ?? ""),
        };
      }
    }
    const expectedVersion = existing ? decimal(existing.row_version) : "0";
    try {
      await this.data.batch(
        `typed-inbox-claim:${prepId}:${expectedVersion}:${attemptOperationId}`,
        { prepId, expectedVersion, attemptOperationId, status: "preparing" },
        async () => [
          this.preparationOp(ctx, prepId, expectedVersion, {
            status: "preparing",
            attempt_operation_id: attemptOperationId,
            lease_expires_at: new Date(nowMs + LEASE_TTL_MS).toISOString(),
            proposal_id: null,
            error_code: null,
            error_message: null,
          }),
        ],
        () => this.assertCurrent(ctx, source),
      );
    } catch (error) {
      if (
        error instanceof AppDataError &&
        (error.status === 409 ||
          ["row_conflict", "row_already_exists"].includes(error.code))
      ) {
        const latest = await this.preparation(prepId).catch(() => null);
        if (latest?.status === "ready" && latest.proposal_id)
          return {
            preparationId: prepId,
            outcome: "already_ready",
            alreadyReady: true,
          };
        return {
          preparationId: prepId,
          outcome: "already_claimed",
          alreadyReady: false,
          holderOperationId:
            typeof latest?.attempt_operation_id === "string"
              ? latest.attempt_operation_id
              : undefined,
        };
      }
      throw error;
    }
    return {
      preparationId: prepId,
      outcome: "claimed",
      alreadyReady: false,
      holderOperationId: attemptOperationId,
    };
  }

  private preparationOp(
    ctx: InboxCaptureContext,
    prepId: string,
    expectedVersion: string,
    fields: JsonRecord,
  ): TypedProducerOp {
    return {
      table: "capture_preparations",
      key: prepId,
      expectedRowVersion: expectedVersion,
      data: this.preparationData(ctx, fields),
      containerId: expectedVersion === "0" ? ctx.channelId : undefined,
    };
  }

  /**
   * Parses and validates the agent's structured output against the claimed context and the typed column limits, so
   * a proposal the server could only reject is failed locally with a stable code instead of being retried.
   */
  validateOutput(ctx: InboxCaptureContext, raw: string): ValidatedInboxProposal {
    const proposal = validatePersonalInboxProposal(parseStructuredProposalOutput(raw), {
      captureItemId: ctx.captureItemId,
      processingGeneration: ctx.processingGeneration,
      sourceMessageId: ctx.sourceMessageId,
      sourceRowVersion: ctx.sourceRowVersion,
      assignmentRevision: ctx.assignmentRevision,
    });
    const fits = (value: unknown, max: number) => JSON.stringify(value).length <= max;
    if (
      !fits(proposal.topics_evidence, 8192) ||
      !fits(proposal.coverage_gaps, 4096) ||
      proposal.options.some(
        (o) =>
          !fits(o.prepared_mentions, 8192) ||
          !fits(o.action_payload, 16384) ||
          !fits(o.referenced_sources, 8192) ||
          !fits(o.preconditions, 4096),
      )
    )
      throw new AppDataError("proposal_field_too_large");
    return proposal;
  }

  /**
   * Validates the agent's structured output and publishes the immutable proposal, its options and the ready
   * preparation in one atomic batch, then proves it by readback. Nothing is written when the fence is stale.
   */
  async publishProposalAndVerify(
    ctx: InboxCaptureContext,
    source: VerifiedMessageSource,
    rawTerminalOutput: string,
    operationId: string,
  ): Promise<{ proposalId: string; contentSha256: string; optionCount: number }> {
    const attemptOperationId = inboxAttemptId(operationId);
    const proposal = this.validateOutput(ctx, rawTerminalOutput);
    const prepId = inboxPreparationId(this.namespace, ctx);
    const proposalId = inboxProposalId(this.namespace, ctx, attemptOperationId);
    await this.data.batch(
      `typed-inbox-proposal:${proposalId}`,
      { proposalId, prepId, contentSha256: proposal.content_sha256 },
      async () => {
        const current = await this.preparation(prepId);
        if (current?.status === "ready")
          throw new AppDataError("inbox_preparation_already_ready");
        const expected = current ? decimal(current.row_version) : "0";
        return [
          {
            table: "capture_proposals",
            key: proposalId,
            expectedRowVersion: "0",
            containerId: ctx.channelId,
            data: {
              capture_item_id: proposal.capture_item_id,
              processing_generation: proposal.processing_generation,
              source_message_id: proposal.source_message_id,
              source_row_version: proposal.source_row_version,
              assignment_revision: proposal.assignment_revision,
              preparing_actor_npub: ctx.assignedCosNpub,
              contract_version: proposal.contract_version,
              skill_version: proposal.skill_version,
              interpretation: proposal.interpretation,
              commentary_message_id: null,
              topics_evidence_json: JSON.stringify(proposal.topics_evidence),
              coverage_gaps_json: JSON.stringify(proposal.coverage_gaps),
              content_sha256: proposal.content_sha256,
            },
          },
          ...proposal.options.map(
            (opt): TypedProducerOp => ({
              table: "proposal_options",
              key: inboxOptionId(proposalId, opt.option_key),
              expectedRowVersion: "0",
              containerId: ctx.channelId,
              data: {
                proposal_id: proposalId,
                option_key: opt.option_key,
                presentation_order: opt.presentation_order,
                is_recommendation: opt.is_recommendation,
                is_chat_handoff: opt.is_chat_handoff,
                label: opt.label,
                rationale: opt.rationale,
                action_kind: opt.action_kind,
                payload_version: opt.payload_version,
                destination_scope_id: opt.destination_scope_id,
                destination_channel_id: opt.destination_channel_id,
                destination_thread_id: opt.destination_thread_id,
                destination_label: opt.destination_label,
                prepared_body: opt.prepared_body,
                prepared_mentions_json: JSON.stringify(opt.prepared_mentions),
                action_payload_json: JSON.stringify(opt.action_payload),
                referenced_sources_json: JSON.stringify(opt.referenced_sources),
                preconditions_json: JSON.stringify(opt.preconditions),
              },
            }),
          ),
          this.preparationOp(ctx, prepId, expected, {
            status: "ready",
            attempt_operation_id: attemptOperationId,
            lease_expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
            proposal_id: proposalId,
            error_code: null,
            error_message: null,
            coverage_json: JSON.stringify({
              coverage_gaps: proposal.coverage_gaps,
              topics_count: proposal.topics_evidence.length,
            }),
          }),
        ];
      },
      () => this.assertCurrent(ctx, source),
    );
    const [persistedProposal, persistedOptions, persistedPrep] =
      await Promise.all([
        this.data.client.row("capture_proposals", proposalId),
        this.data.rows("proposal_options", [
          { column: "proposal_id", op: "eq", value: proposalId },
        ]),
        this.data.client.row("capture_preparations", prepId),
      ]);
    if (
      persistedProposal.deleted_at != null ||
      persistedProposal.content_sha256 !== proposal.content_sha256 ||
      persistedProposal.created_by_actor_id !== ctx.assignedCosActorId ||
      persistedOptions.length !== proposal.options.length ||
      persistedPrep.deleted_at != null ||
      persistedPrep.status !== "ready" ||
      persistedPrep.proposal_id !== proposalId
    )
      throw new AppDataError("inbox_proposal_readback_mismatch");
    return {
      proposalId,
      contentSha256: proposal.content_sha256,
      optionCount: persistedOptions.length,
    };
  }

  /** Marks this agent's own preparation failed with a bounded code. The row is never another agent's. */
  async markPreparationFailed(
    ctx: InboxCaptureContext,
    source: VerifiedMessageSource,
    operationId: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    const attemptOperationId = inboxAttemptId(operationId);
    const prepId = inboxPreparationId(this.namespace, ctx);
    const current = await this.preparation(prepId);
    if (current?.status === "ready") return;
    const expected = current ? decimal(current.row_version) : "0";
    await this.data.batch(
      `typed-inbox-fail:${prepId}:${expected}:${attemptOperationId}:${errorCode}`,
      { prepId, expected, errorCode },
      async () => [
        this.preparationOp(ctx, prepId, expected, {
          status: "failed",
          attempt_operation_id: attemptOperationId,
          lease_expires_at: new Date().toISOString(),
          proposal_id: null,
          error_code: errorCode.slice(0, 128),
          error_message: errorMessage.slice(0, 512),
        }),
      ],
      () => this.assertCurrent(ctx, source),
    );
  }

  /**
   * Active captures of the owner's Inbox that have no ready preparation under the current assignment
   * (never claimed, failed, expired or lease-lapsed): the recovery set after a restart or reconnect.
   */
  async findUnclaimedCaptures(
    channelId: string,
    nowMs = Date.now(),
  ): Promise<Array<{ item: JsonRecord; stale: JsonRecord | null }>> {
    const authority = await this.authority(channelId);
    if (!authority) return [];
    const bindings = await this.bindingsOf(authority);
    if (bindings.length !== 1) return [];
    const binding = bindings[0]!;
    if (
      binding.provisioning_state !== "active" ||
      binding.owner_actor_id !== authority.ownerActorId ||
      binding.assigned_cos_npub !== this.agentNpub ||
      binding.assigned_cos_actor_id !== authority.agentActorId ||
      binding.runtime_kind !== "autopilot"
    )
      return [];
    // `container_id` is not a filterable column of the typed tables and no declared index leads with `disposition`,
    // so the agent lists the captures it can read (its Inbox channels only) and narrows them here.
    const items = (await this.data.rows("capture_items", []))
      .filter(
        (row) =>
          row.container_id === channelId &&
          row.disposition === "active" &&
          row.created_by_actor_id === authority.ownerActorId &&
          row.active_selection_id == null &&
          row.active_handoff_id == null,
      )
      .sort((a, b) =>
        `${a.captured_at}|${a.id}`.localeCompare(`${b.captured_at}|${b.id}`),
      );
    const out: Array<{ item: JsonRecord; stale: JsonRecord | null }> = [];
    for (const item of items) {
      // Equality plus this order must be a prefix of the declared [capture_item_id, processing_generation] index.
      const preps = await this.data.rows(
        "capture_preparations",
        [{ column: "capture_item_id", op: "eq", value: item.id }],
        [{ column: "processing_generation", direction: "asc" }],
      );
      const matching = preps.find(
        (p) =>
          String(p.processing_generation) ===
            String(item.processing_generation) &&
          String(p.assignment_revision) ===
            String(binding.assignment_revision) &&
          p.assigned_producer_actor_id === authority.agentActorId,
      );
      if (!matching) out.push({ item, stale: null });
      else if (matching.status === "ready") continue;
      else if (["failed", "expired"].includes(String(matching.status)))
        out.push({ item, stale: matching });
      else {
        const leaseMs = Date.parse(String(matching.lease_expires_at ?? ""));
        if (!Number.isFinite(leaseMs) || leaseMs <= nowMs)
          out.push({ item, stale: matching });
      }
    }
    return out;
  }
}
