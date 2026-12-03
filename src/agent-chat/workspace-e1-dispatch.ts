import { createHash } from "node:crypto";
import type { Event } from "nostr-tools";
import {
  E1_ERROR_CODES,
  E1Error,
  computeEffectKey,
  decodeBase64Url,
  npubToCanonicalHex,
  randomUuidV4,
  type E1AddressingContext,
  type E1InstructionRecipient,
} from "../crypto/workspace-e1.ts";
import {
  assertClearFieldsOnly,
  encodeMessagePayload,
  verifyExplicitMentionAddressing,
  type DecodedE1Payload,
  type E1StructuredMention,
} from "../crypto/e1-private-payloads.ts";
import type { WorkspaceE1BrokerCustody } from "../signing/workspace-e1-broker-ops.ts";
import { redactEncryptedErrorText } from "../signing/encrypted-session-policy.ts";
import type { WorkspaceE1ExecutionStore, E1OpaqueDispatchRef } from "./workspace-e1-execution-store.ts";

export interface E1HydratedRevision {
  workspace_uuid: string;
  family: string;
  record_uuid: string;
  revision_write_uuid: string;
  channel_uuid: string;
  thread_uuid: string;
  scope_uuid: string;
  m_event: Event;
  i_event: Event;
  container_bytes: Uint8Array;
  current_policy_generation?: string;
}

export interface E1AuthorityCheckContext {
  phase: "pre_inference" | "pre_effect";
  workspace_uuid: string;
  family: string;
  record_uuid: string;
  revision_write_uuid: string;
  channel_uuid: string;
  thread_uuid: string;
  author_pubkey: string;
  bot_pubkey: string;
  instruction_uuid: string;
  policy_generation: string;
  epoch: string;
}

export interface E1EncryptedReplyRequest {
  workspace_uuid: string;
  channel_uuid: string;
  /** Existing reply thread, or the new thread UUID signed in a root manifest. */
  thread_uuid: string;
  create_thread?: boolean;
  expected_policy_generation: number;
  operation_uuid: string;
  record_uuid: string;
  revision_write_uuid: string;
  e1: {
    m_event: Event;
    container_b64url: string;
    i_event?: Event | null;
  };
}

export interface E1EncryptedReplyReceipt {
  record_id: string;
  revision_write_uuid: string;
  operation_uuid: string;
  replayed?: boolean;
}

export interface WorkspaceE1DispatchTransport {
  /** Hydrates exact immutable ciphertext revision + signed M/I from NStack. */
  hydrateRevision(ref: Pick<E1OpaqueDispatchRef, "workspace_uuid" | "family" | "record_uuid" | "revision_write_uuid" | "channel_uuid" | "thread_uuid" | "content_digest" | "m_event" | "i_event" | "container_b64url" | "storage_object_id">): Promise<E1HydratedRevision>;
  /** Rechecks live ACL, current policy/mode/epoch, non-deleted revision, and agent standing. */
  checkCurrentAuthority(ctx: E1AuthorityCheckContext): Promise<boolean>;
  /** Checks whether NStack already recorded a receipt for this `(author, operation_uuid)`. */
  lookupWriteReceipt?(input: { workspace_uuid: string; author_pubkey: string; operation_uuid: string }): Promise<E1EncryptedReplyReceipt | null>;
  /** Submits an encrypted reply write (idempotent by `operation_uuid` per §5.3). */
  publishEncryptedReply(request: E1EncryptedReplyRequest): Promise<E1EncryptedReplyReceipt>;
}

export interface WorkspaceE1ModelRunner {
  /**
   * Executes bounded active-memory inference on verified decrypted content.
   * Plaintext lives ONLY in active call memory — never persisted to durable queues/logs.
   */
  runInference(input: {
    workspace_uuid: string;
    family: string;
    record_uuid: string;
    revision_write_uuid: string;
    channel_uuid: string;
    thread_uuid: string;
    author_pubkey: string;
    decoded: DecodedE1Payload;
    /** Opaque claim binding (no content) so executor tool audits tie to the exact execution. */
    instruction_uuid?: string;
    execution_id?: string;
  }): Promise<{
    replyBody: string;
    mentions?: E1StructuredMention[];
    metadata?: Record<string, unknown>;
  }>;
}

export type WorkspaceE1DispatchOutcome =
  | {
    status: "completed";
    disposition: "claimed" | "resume" | "completed";
    execution_id: string;
    result_ref: string;
    modelInvoked: boolean;
    reconciledFromReceipt: boolean;
  }
  | {
    status: "uncertain";
    execution_id: string;
    effect_key: string;
    reason: string;
  };

/**
 * Trusted local E1 receiver dispatcher (ENC-04/09).
 *
 * Enforces end-to-end:
 * - Ciphertext-only durable queue ingestion (`WorkspaceE1ExecutionStore`).
 * - Exact immutable revision hydration + reviewed §4.4.1 verification inside broker custody.
 * - Mandatory post-decrypt `verifyExplicitMentionAddressing` (visible tag in body + structured agent mention).
 * - Mandatory live authority recheck BOTH before inference AND immediately before reply/side-effect.
 * - Monotonic `lease_generation` fencing + resumable execution across restarts without duplicate replies.
 * - Frozen ciphertext reply intent + `operation_uuid` receipt reconciliation on lost ack.
 * - Explicit `uncertain` handling for non-receipted external effects (never blind auto-retry).
 */
export class WorkspaceE1Dispatcher {
  readonly runtimeId: string;

  constructor(private readonly deps: {
    custody: WorkspaceE1BrokerCustody;
    store: WorkspaceE1ExecutionStore;
    transport: WorkspaceE1DispatchTransport;
    modelRunner: WorkspaceE1ModelRunner;
    withBotSecretKey: <T>(botPubkeyHex: string, fn: (secretKey: Uint8Array) => Promise<T>) => Promise<T>;
    nowSeconds?: () => number;
    runtimeId?: string;
  }) {
    this.runtimeId = deps.runtimeId ?? deps.store.getOrCreateRuntimeId();
  }

  /**
   * Enqueues an opaque ciphertext dispatch ref into durable storage (zero plaintext)
   * and executes it through the verified E1 receiver pipeline.
   */
  async dispatchOpaqueRef(input: {
    botPubkeyHex: string;
    ref: {
      workspace_uuid: string;
      family: string;
      record_uuid: string;
      revision_write_uuid: string;
      channel_uuid: string;
      thread_uuid: string;
      content_digest: string;
      m_event: Event;
      i_event: Event;
      container_b64url?: string | null;
      storage_object_id?: string | null;
      expires_seconds: number;
    };
  }): Promise<WorkspaceE1DispatchOutcome> {
    const queued = this.deps.store.enqueueOpaqueDispatch(input.ref);
    try {
      const outcome = await this.executeQueuedRef(input.botPubkeyHex, queued);
      if (outcome.status === "completed") {
        this.deps.store.updateDispatchState(queued.dispatch_id, "completed");
      }
      return outcome;
    } catch (error) {
      if (error instanceof E1Error) {
        if (error.code === E1_ERROR_CODES.INSTRUCTION_STALE) {
          this.deps.store.updateDispatchState(queued.dispatch_id, "failed_expired");
        } else if (error.code === E1_ERROR_CODES.AUTHORITY_CHANGED) {
          this.deps.store.updateDispatchState(queued.dispatch_id, "failed_authority");
        }
        throw new E1Error(error.code, redactEncryptedErrorText(error.message), error.httpStatus);
      }
      throw new Error(redactEncryptedErrorText(error instanceof Error ? error.message : "e1_dispatch_failed"));
    }
  }

  async executeQueuedRef(botPubkeyHex: string, queued: E1OpaqueDispatchRef): Promise<WorkspaceE1DispatchOutcome> {
    const nowSeconds = this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000);
    const hydrated = await this.deps.transport.hydrateRevision(queued);

    // Ensure hydrated revision matches the queued immutable reference (prevents server swap)
    if (hydrated.workspace_uuid !== queued.workspace_uuid
      || hydrated.family !== queued.family
      || hydrated.record_uuid !== queued.record_uuid
      || hydrated.revision_write_uuid !== queued.revision_write_uuid
      || hydrated.channel_uuid !== queued.channel_uuid
      || hydrated.thread_uuid !== queued.thread_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Hydrated revision does not match queued immutable dispatch ref", 422);
    }

    let verifiedDecoded: DecodedE1Payload | null = null;

    const decision = await this.deps.custody.verifyInstructionForExecutionInCustody({
      botPubkeyHex,
      instructionEvent: hydrated.i_event,
      writeEvent: hydrated.m_event,
      containerBytes: hydrated.container_bytes,
      nowSeconds,
      currentPolicyGeneration: hydrated.current_policy_generation,
      runtimeId: this.runtimeId,
      verifyAddressing: (ctx: E1AddressingContext) => {
        const res = verifyExplicitMentionAddressing({
          family: ctx.writeManifest.header.family,
          plaintextBytes: ctx.plaintext,
          recipientPubkeyHex: ctx.selfPubkey,
        });
        if (!res.ok) return false;
        verifiedDecoded = res.decoded;
        return true;
      },
      checkCurrentAuthority: async (ctx: E1AddressingContext) => {
        return await this.deps.transport.checkCurrentAuthority({
          phase: "pre_inference",
          workspace_uuid: ctx.instruction.workspace_uuid,
          family: ctx.instruction.family,
          record_uuid: ctx.instruction.record_uuid,
          revision_write_uuid: ctx.instruction.revision_write_uuid,
          channel_uuid: ctx.instruction.channel_uuid,
          thread_uuid: ctx.instruction.thread_uuid,
          author_pubkey: ctx.writeManifest.author_pubkey,
          bot_pubkey: botPubkeyHex,
          instruction_uuid: ctx.instruction.instruction_uuid,
          policy_generation: ctx.instruction.policy_generation,
          epoch: ctx.instruction.epoch,
        });
      },
      claimExecution: (req) => this.deps.store.claimExecution(req),
    });

    // Already completed within TTL -> zero model invocation, zero duplicate effect!
    if (decision.disposition === "completed") {
      return {
        status: "completed",
        disposition: "completed",
        execution_id: decision.claim.execution_id,
        result_ref: decision.resultRef,
        modelInvoked: false,
        reconciledFromReceipt: true,
      };
    }

    if (!verifiedDecoded) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Verified decoded payload missing after addressing gate", 422);
    }

    const { instruction, writeManifest, claim } = decision;
    const heldLease = claim.lease_generation;
    const replyStepId = "final_reply";
    const replyEffectKey = await computeEffectKey(instruction.workspace_uuid, instruction.instruction_uuid, replyStepId);

    // Check if we are resuming an already-prepared reply effect intent (e.g. crash/lost-ack recovery!)
    const existingReplyIntent = this.deps.store.getEffectIntent(replyEffectKey);
    if (existingReplyIntent) {
      if (existingReplyIntent.state === "done" && existingReplyIntent.receipt_ref) {
        this.deps.store.completeClaim({
          workspace_uuid: instruction.workspace_uuid,
          instruction_uuid: instruction.instruction_uuid,
          held_lease_generation: heldLease,
          result_ref: existingReplyIntent.receipt_ref,
        });
        return {
          status: "completed",
          disposition: decision.disposition,
          execution_id: claim.execution_id,
          result_ref: existingReplyIntent.receipt_ref,
          modelInvoked: false,
          reconciledFromReceipt: true,
        };
      }
      if (existingReplyIntent.state === "uncertain") {
        return {
          status: "uncertain",
          execution_id: claim.execution_id,
          effect_key: existingReplyIntent.effect_key,
          reason: "Pending external effect lacks receipt confirmation; refusing automatic retry",
        };
      }
      if (existingReplyIntent.state === "pending") {
        // Reconcile pending reply intent by receipt first; NEVER re-run model or mint a second operation_uuid!
        const reconciled = await this.reconcileOrResendReplyIntent({
          botPubkeyHex,
          instruction,
          writeManifest,
          claimExecutionId: claim.execution_id,
          heldLease,
          intent: existingReplyIntent,
          disposition: decision.disposition,
        });
        return reconciled;
      }
    }

    // Fresh execution (or crash before reply intent persisted): run bounded active-memory inference
    this.deps.store.assertLeaseCurrent(instruction.workspace_uuid, instruction.instruction_uuid, heldLease);
    const modelOutput = await this.deps.modelRunner.runInference({
      workspace_uuid: instruction.workspace_uuid,
      family: instruction.family,
      record_uuid: instruction.record_uuid,
      revision_write_uuid: instruction.revision_write_uuid,
      channel_uuid: instruction.channel_uuid,
      thread_uuid: instruction.thread_uuid,
      author_pubkey: writeManifest.author_pubkey,
      decoded: verifiedDecoded,
      instruction_uuid: instruction.instruction_uuid,
      execution_id: claim.execution_id,
    });

    // Mandatory post-inference / pre-effect authority AND lease recheck (§4.4.1 step 6 & 5.4)
    this.deps.store.assertLeaseCurrent(instruction.workspace_uuid, instruction.instruction_uuid, heldLease);
    const stillAuthorized = await this.deps.transport.checkCurrentAuthority({
      phase: "pre_effect",
      workspace_uuid: instruction.workspace_uuid,
      family: instruction.family,
      record_uuid: instruction.record_uuid,
      revision_write_uuid: instruction.revision_write_uuid,
      channel_uuid: instruction.channel_uuid,
      thread_uuid: instruction.thread_uuid,
      author_pubkey: writeManifest.author_pubkey,
      bot_pubkey: botPubkeyHex,
      instruction_uuid: instruction.instruction_uuid,
      policy_generation: instruction.policy_generation,
      epoch: instruction.epoch,
    });
    if (!stillAuthorized) {
      throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Authority revoked before encrypted reply effect", 409);
    }

    // Build exact e1-private-payloads-v1 message payload and encrypt inside broker custody (bot signs itself).
    // The reply stays in the originating location and never addresses or notifies anyone: mentions in
    // model output are not trusted recipient authority, so no agent I and no notify list are emitted.
    const replyRecordUuid = randomUuidV4();
    const replyRevisionUuid = randomUuidV4();
    const replyOperationUuid = randomUuidV4();
    const createThread = !instruction.thread_uuid;
    const targetThreadUuid = instruction.thread_uuid || randomUuidV4();
    const replyPayloadBytes = encodeMessagePayload({
      body: modelOutput.replyBody,
      mentions: [],
      thread_title: "",
      metadata: {
        in_reply_to_record_uuid: instruction.record_uuid,
        in_reply_to_revision_uuid: instruction.revision_write_uuid,
      },
    });
    const expectedPolicyGeneration = Number(this.deps.custody.getStatus(botPubkeyHex, instruction.workspace_uuid).policy_generation);

    const encryptedReply = await this.deps.withBotSecretKey(botPubkeyHex, async (botSecretKey) =>
      await this.deps.custody.encryptAndSignWrite({
        botPubkeyHex,
        botSecretKey,
        workspace_uuid: instruction.workspace_uuid,
        app_namespace: writeManifest.header.app_namespace,
        family: "message",
        purpose: "record",
        record_uuid: replyRecordUuid,
        revision_write_uuid: replyRevisionUuid,
        operation_uuid: replyOperationUuid,
        channel_uuid: instruction.channel_uuid,
        thread_uuid: targetThreadUuid,
        scope_uuid: instruction.scope_uuid,
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: createThread ? "root" : "reply",
        operation: "create",
        notify_pubkeys: [],
        plaintextBase64: Buffer.from(replyPayloadBytes).toString("base64"),
        nowSeconds: this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000),
      }),
    );

    const clearRequestBody: Record<string, unknown> = {
      expected_policy_generation: expectedPolicyGeneration,
      ...(createThread ? { create_thread: true } : { thread_id: targetThreadUuid }),
      e1: {
        m_event: encryptedReply.m_event,
        container_b64url: encryptedReply.container_b64url,
      },
    };
    assertClearFieldsOnly("message", clearRequestBody);

    const frozenRequest: E1EncryptedReplyRequest = {
      workspace_uuid: instruction.workspace_uuid,
      channel_uuid: instruction.channel_uuid,
      thread_uuid: targetThreadUuid,
      ...(createThread ? { create_thread: true } : {}),
      expected_policy_generation: expectedPolicyGeneration,
      operation_uuid: replyOperationUuid,
      record_uuid: replyRecordUuid,
      revision_write_uuid: replyRevisionUuid,
      e1: {
        m_event: encryptedReply.m_event,
        container_b64url: encryptedReply.container_b64url,
      },
    };
    const frozenRequestJson = JSON.stringify(frozenRequest);
    const paramsDigest = createHash("sha256").update(frozenRequestJson, "utf8").digest("hex");

    // Persist ciphertext-only reply intent BEFORE network send!
    const intent = await this.deps.store.prepareEffectIntent({
      workspace_uuid: instruction.workspace_uuid,
      instruction_uuid: instruction.instruction_uuid,
      step_id: replyStepId,
      params_digest: paramsDigest,
      held_lease_generation: heldLease,
      supports_receipt: true,
      operation_uuid: replyOperationUuid,
      frozen_request_json: frozenRequestJson,
    });

    const receipt = await this.deps.transport.publishEncryptedReply(frozenRequest);
    const resultRef = `${receipt.record_id}:${receipt.revision_write_uuid}:${receipt.operation_uuid}`;
    this.deps.store.markEffectDone({
      effect_key: intent.effect_key,
      workspace_uuid: instruction.workspace_uuid,
      instruction_uuid: instruction.instruction_uuid,
      held_lease_generation: heldLease,
      receipt_ref: resultRef,
    });
    this.deps.store.completeClaim({
      workspace_uuid: instruction.workspace_uuid,
      instruction_uuid: instruction.instruction_uuid,
      held_lease_generation: heldLease,
      result_ref: resultRef,
    });

    return {
      status: "completed",
      disposition: decision.disposition,
      execution_id: claim.execution_id,
      result_ref: resultRef,
      modelInvoked: true,
      reconciledFromReceipt: false,
    };
  }

  /**
   * External side-effect fencing helper for non-reply effects (e.g. third-party webhooks/email).
   * If `supportsReceipt === false` and an attempt fails ambiguously, marks `uncertain` and
   * NEVER auto-retries on resume (§4.4.1 step 5.3).
   */
  async executeExternalEffect<T>(input: {
    workspace_uuid: string;
    instruction_uuid: string;
    step_id: string;
    params_digest: string;
    held_lease_generation: number;
    supports_receipt: boolean;
    reconcileReceipt?: (operationUuid: string) => Promise<string | null>;
    execute: (operationUuid: string) => Promise<{ receiptRef: string; result: T }>;
  }): Promise<{ status: "done"; receiptRef: string; replayed: boolean; result?: T } | { status: "uncertain"; effectKey: string }> {
    const intent = await this.deps.store.prepareEffectIntent({
      workspace_uuid: input.workspace_uuid,
      instruction_uuid: input.instruction_uuid,
      step_id: input.step_id,
      params_digest: input.params_digest,
      held_lease_generation: input.held_lease_generation,
      supports_receipt: input.supports_receipt,
    });
    if (intent.state === "done" && intent.receipt_ref) {
      return { status: "done", receiptRef: intent.receipt_ref, replayed: true };
    }
    if (intent.state === "uncertain") {
      return { status: "uncertain", effectKey: intent.effect_key };
    }
    if (input.supports_receipt && input.reconcileReceipt) {
      const existingReceipt = await input.reconcileReceipt(intent.operation_uuid);
      if (existingReceipt) {
        this.deps.store.markEffectDone({
          effect_key: intent.effect_key,
          workspace_uuid: input.workspace_uuid,
          instruction_uuid: input.instruction_uuid,
          held_lease_generation: input.held_lease_generation,
          receipt_ref: existingReceipt,
        });
        return { status: "done", receiptRef: existingReceipt, replayed: true };
      }
    }
    this.deps.store.assertLeaseCurrent(input.workspace_uuid, input.instruction_uuid, input.held_lease_generation);
    try {
      const out = await input.execute(intent.operation_uuid);
      this.deps.store.markEffectDone({
        effect_key: intent.effect_key,
        workspace_uuid: input.workspace_uuid,
        instruction_uuid: input.instruction_uuid,
        held_lease_generation: input.held_lease_generation,
        receipt_ref: out.receiptRef,
      });
      return { status: "done", receiptRef: out.receiptRef, replayed: false, result: out.result };
    } catch (error) {
      if (!input.supports_receipt) {
        this.deps.store.markEffectUncertain({
          effect_key: intent.effect_key,
          workspace_uuid: input.workspace_uuid,
          instruction_uuid: input.instruction_uuid,
          held_lease_generation: input.held_lease_generation,
        });
        return { status: "uncertain", effectKey: intent.effect_key };
      }
      throw error;
    }
  }

  private async reconcileOrResendReplyIntent(input: {
    botPubkeyHex: string;
    instruction: { workspace_uuid: string; family: string; record_uuid: string; revision_write_uuid: string; channel_uuid: string; thread_uuid: string; instruction_uuid: string; policy_generation: string; epoch: string };
    writeManifest: { author_pubkey: string };
    claimExecutionId: string;
    heldLease: number;
    intent: ReturnType<WorkspaceE1ExecutionStore["getEffectIntent"]> & {};
    disposition: "claimed" | "resume";
  }): Promise<WorkspaceE1DispatchOutcome> {
    this.deps.store.assertLeaseCurrent(input.instruction.workspace_uuid, input.instruction.instruction_uuid, input.heldLease);

    // 1. Check receipt first (handles lost ack with ZERO duplicate write!)
    if (this.deps.transport.lookupWriteReceipt) {
      const existingReceipt = await this.deps.transport.lookupWriteReceipt({
        workspace_uuid: input.instruction.workspace_uuid,
        author_pubkey: input.botPubkeyHex,
        operation_uuid: input.intent.operation_uuid,
      });
      if (existingReceipt) {
        const resultRef = `${existingReceipt.record_id}:${existingReceipt.revision_write_uuid}:${existingReceipt.operation_uuid}`;
        this.deps.store.markEffectDone({
          effect_key: input.intent.effect_key,
          workspace_uuid: input.instruction.workspace_uuid,
          instruction_uuid: input.instruction.instruction_uuid,
          held_lease_generation: input.heldLease,
          receipt_ref: resultRef,
        });
        this.deps.store.completeClaim({
          workspace_uuid: input.instruction.workspace_uuid,
          instruction_uuid: input.instruction.instruction_uuid,
          held_lease_generation: input.heldLease,
          result_ref: resultRef,
        });
        return {
          status: "completed",
          disposition: input.disposition,
          execution_id: input.claimExecutionId,
          result_ref: resultRef,
          modelInvoked: false,
          reconciledFromReceipt: true,
        };
      }
    }

    // 2. No receipt yet: recheck pre-effect authority & lease, then resend EXACT frozen ciphertext bytes (same operation_uuid!)
    const stillAuthorized = await this.deps.transport.checkCurrentAuthority({
      phase: "pre_effect",
      workspace_uuid: input.instruction.workspace_uuid,
      family: input.instruction.family,
      record_uuid: input.instruction.record_uuid,
      revision_write_uuid: input.instruction.revision_write_uuid,
      channel_uuid: input.instruction.channel_uuid,
      thread_uuid: input.instruction.thread_uuid,
      author_pubkey: input.writeManifest.author_pubkey,
      bot_pubkey: input.botPubkeyHex,
      instruction_uuid: input.instruction.instruction_uuid,
      policy_generation: input.instruction.policy_generation,
      epoch: input.instruction.epoch,
    });
    if (!stillAuthorized) {
      throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Authority revoked before resumed encrypted reply effect", 409);
    }
    if (!input.intent.frozen_request_json) {
      this.deps.store.markEffectUncertain({
        effect_key: input.intent.effect_key,
        workspace_uuid: input.instruction.workspace_uuid,
        instruction_uuid: input.instruction.instruction_uuid,
        held_lease_generation: input.heldLease,
      });
      return {
        status: "uncertain",
        execution_id: input.claimExecutionId,
        effect_key: input.intent.effect_key,
        reason: "Missing frozen ciphertext request bytes for pending reply intent",
      };
    }

    const frozenRequest = JSON.parse(input.intent.frozen_request_json) as E1EncryptedReplyRequest;
    const receipt = await this.deps.transport.publishEncryptedReply(frozenRequest);
    const resultRef = `${receipt.record_id}:${receipt.revision_write_uuid}:${receipt.operation_uuid}`;
    this.deps.store.markEffectDone({
      effect_key: input.intent.effect_key,
      workspace_uuid: input.instruction.workspace_uuid,
      instruction_uuid: input.instruction.instruction_uuid,
      held_lease_generation: input.heldLease,
      receipt_ref: resultRef,
    });
    this.deps.store.completeClaim({
      workspace_uuid: input.instruction.workspace_uuid,
      instruction_uuid: input.instruction.instruction_uuid,
      held_lease_generation: input.heldLease,
      result_ref: resultRef,
    });
    return {
      status: "completed",
      disposition: input.disposition,
      execution_id: input.claimExecutionId,
      result_ref: resultRef,
      modelInvoked: false,
      reconciledFromReceipt: Boolean(receipt.replayed),
    };
  }
}
