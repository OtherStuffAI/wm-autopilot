import type { Event } from "nostr-tools";
import {
  E1_ERROR_CODES,
  E1Error,
  decodeBase64Url,
  encodeBase64Url,
  npubToCanonicalHex,
  randomUuidV4,
  verifyWriteManifestEvent,
  type E1InstructionRecipient,
} from "../crypto/workspace-e1.ts";
import {
  CLEAR_FIELDS,
  buildDocumentContentV1,
  decodeDocumentPayload,
  decodeMessagePayload,
  decodeTaskPayload,
  encodeDocumentPayload,
  encodeMessagePayload,
  encodeTaskPayload,
  parseDocumentContentV1,
  type E1PilotFamily,
  type E1StructuredMention,
} from "../crypto/e1-private-payloads.ts";
import type { WorkspaceE1BrokerCustody } from "../signing/workspace-e1-broker-ops.ts";
import { applyFlightDeckMentions } from "../mcp/flightdeck-mentions.ts";

/**
 * Encrypted NStack E1 record wire metadata (`metadata.e1` per ENC-03 early proposal).
 * Note: aligned to proposed ENC-03 contract (`enc03-api-early-fromqueue.md`); live NStack
 * route availability remains unverified until ENC-03 lands and is integration-tested.
 */
export interface NStackE1RecordEnvelope {
  v: 1;
  family: E1PilotFamily;
  record_uuid: string;
  revision_write_uuid: string;
  content_digest: string;
  epoch: string;
  key_id: string;
  policy_generation: string;
  m_event: Event;
  container_b64url?: string;
  storage_object_id?: string;
  i_event?: Event;
  instruction_status?: string;
  notify_pubkeys?: string[];
}

export interface NStackE1RawMessageRow {
  id: string;
  workspace_id: string;
  channel_id: string;
  scope_id?: string | null;
  thread_id?: string | null;
  row_version?: number;
  created_at?: string;
  created_by_actor_npub?: string | null;
  metadata?: { e1?: NStackE1RecordEnvelope } & Record<string, unknown>;
}

export interface NStackE1RawTaskRow {
  id: string;
  workspace_id: string;
  channel_id?: string | null;
  scope_id?: string | null;
  thread_id?: string | null;
  state: string;
  row_version: number;
  metadata?: { e1?: NStackE1RecordEnvelope } & Record<string, unknown>;
}

export interface NStackE1RawDocRow {
  id: string;
  workspace_id: string;
  channel_id?: string | null;
  scope_id?: string | null;
  row_version: number;
  metadata?: { e1?: NStackE1RecordEnvelope } & Record<string, unknown>;
}

export interface WorkspaceE1NStackAdapter {
  getWorkspaceEncryptionState(workspaceId: string): Promise<{
    mode: "standard" | "encrypted_active" | "encrypted_paused";
    generation: number;
    active_epoch: number;
    key_id: string;
    membership_revision?: number;
  }>;
  listEncryptedMessages(input: {
    workspaceId: string;
    channelId: string;
    threadId?: string | null;
    limit?: number;
  }): Promise<{ messages: NStackE1RawMessageRow[]; complete?: boolean }>;
  postEncryptedMessage(input: {
    workspaceId: string;
    channelId: string;
    body: Record<string, unknown>;
  }): Promise<{ message: NStackE1RawMessageRow; e1_receipts?: unknown }>;
  postEncryptedTask(input: {
    workspaceId: string;
    channelId: string;
    body: Record<string, unknown>;
  }): Promise<{ task: NStackE1RawTaskRow; e1_receipts?: unknown }>;
  getEncryptedTask(input: {
    workspaceId: string;
    taskId: string;
  }): Promise<{ task: NStackE1RawTaskRow }>;
  patchEncryptedTask(input: {
    workspaceId: string;
    taskId: string;
    body: Record<string, unknown>;
  }): Promise<{ task: NStackE1RawTaskRow; e1_receipts?: unknown }>;
  acquireEditLease(input: {
    workspaceId: string;
    entityType: "task" | "doc";
    entityId: string;
  }): Promise<{ lease_token: string }>;
  uploadEncryptedDocBody(input: {
    workspaceId: string;
    bytes: Uint8Array;
  }): Promise<{ storage_object_id: string }>;
  downloadEncryptedDocBody(input: {
    workspaceId: string;
    documentId: string;
    revisionWriteUuid: string;
    storageObjectId: string;
  }): Promise<Uint8Array>;
  postEncryptedDoc(input: {
    workspaceId: string;
    channelId: string;
    body: Record<string, unknown>;
  }): Promise<{ doc: NStackE1RawDocRow; e1_receipts?: unknown }>;
  getEncryptedDoc(input: {
    workspaceId: string;
    documentId: string;
  }): Promise<{ doc: NStackE1RawDocRow }>;
  patchEncryptedDoc(input: {
    workspaceId: string;
    documentId: string;
    body: Record<string, unknown>;
  }): Promise<{ doc: NStackE1RawDocRow; e1_receipts?: unknown }>;
}

const FENCE_CLEAR_FIELDS = ["expected_policy_generation", "expected_membership_revision"] as const;

/**
 * Rejects any clear request key outside `CLEAR_FIELDS[family]` + normative §5.3 fences
 * (`expected_policy_generation`, `expected_membership_revision`).
 */
export function assertEncryptedNStackRequestBody(family: E1PilotFamily, body: Record<string, unknown>): void {
  const allowed = new Set<string>([...CLEAR_FIELDS[family], ...FENCE_CLEAR_FIELDS]);
  const extra = Object.keys(body).filter((key) => !allowed.has(key));
  if (extra.length > 0) {
    throw new E1Error(
      E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED,
      `Encrypted ${family} transport request contains disallowed clear fields: ${extra.sort().join(", ")}`,
      422,
    );
  }
}

export interface WorkspaceE1ToolCallContext {
  sessionId: string;
  workspaceId: string;
  channelId: string | null;
  threadId: string | null;
  taskId: string | null;
  documentId: string | null;
  scopeId: string | null;
  botPubkeyHex: string;
  withBotSecretKey: <T>(fn: (secretKey: Uint8Array) => Promise<T>) => Promise<T>;
}

export interface WorkspaceE1FlightDeckToolHandler {
  handleAction(
    action: string,
    body: Record<string, unknown>,
    ctx: WorkspaceE1ToolCallContext,
  ): Promise<Response>;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function toStructuredMentions(raw: unknown): E1StructuredMention[] {
  if (!Array.isArray(raw)) return [];
  const out: E1StructuredMention[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if ((obj.type === "agent" || obj.type === "person") && typeof obj.npub === "string" && obj.npub.trim()) {
      out.push({
        type: obj.type,
        npub: obj.npub.trim(),
        label: typeof obj.label === "string" ? obj.label : "",
      });
    }
  }
  return out;
}

/**
 * Typed crypto-aware Flight Deck tool handler for the isolated local pilot (`message`, `task`, `document`).
 *
 * - Decrypts inside broker custody with mandatory `m_event` + `expectedContext` + strict `e1-private-payloads-v1`.
 * - Encrypts and signs `M` (9338) and optional same-author `explicit_mention` `I` (9339) strictly as the bot.
 * - Rechecks live policy (`encrypted_active`, not `encrypted_paused`) and optional `checkLiveAuthority` before every write.
 * - Fails closed with `409 unsupported_crypto_capability` on any unsupported action or family (zero plaintext fallback).
 */
export class WorkspaceE1FlightDeckTools implements WorkspaceE1FlightDeckToolHandler {
  constructor(private readonly deps: {
    custody: WorkspaceE1BrokerCustody;
    adapter: WorkspaceE1NStackAdapter;
    checkLiveAuthority?: (ctx: {
      action: string;
      sessionId: string;
      workspaceId: string;
      botPubkeyHex: string;
    }) => boolean | Promise<boolean>;
    nowSeconds?: () => number;
  }) {}

  async handleAction(
    action: string,
    body: Record<string, unknown>,
    ctx: WorkspaceE1ToolCallContext,
  ): Promise<Response> {
    try {
      if (this.deps.checkLiveAuthority) {
        const ok = await this.deps.checkLiveAuthority({
          action,
          sessionId: ctx.sessionId,
          workspaceId: ctx.workspaceId,
          botPubkeyHex: ctx.botPubkeyHex,
        });
        if (!ok) {
          throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Live authority revoked for encrypted tool call", 409);
        }
      }

      if (action === "thread_read") return Response.json(await this.handleThreadRead(body, ctx));
      if (action === "chat_reply") return Response.json(await this.handleChatReply(body, ctx));
      if (action === "task_create") return Response.json(await this.handleTaskCreate(body, ctx));
      if (action === "task_get") return Response.json(await this.handleTaskGet(body, ctx));
      if (action === "task_state") return Response.json(await this.handleTaskState(body, ctx));
      if (action === "doc_create") return Response.json(await this.handleDocCreate(body, ctx));
      if (action === "doc_get") return Response.json(await this.handleDocGet(body, ctx));
      if (action === "doc_update") return Response.json(await this.handleDocUpdate(body, ctx));

      throw new E1Error(
        E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
        `Encrypted Flight Deck tool action "${action}" is not enabled in this local pilot`,
        409,
      );
    } catch (error) {
      if (error instanceof E1Error) {
        return Response.json({ error: error.message, code: error.code }, { status: error.httpStatus });
      }
      return Response.json(
        { error: error instanceof Error ? error.message : "Encrypted Flight Deck tool failed", code: "encrypted_tool_error" },
        { status: 500 },
      );
    }
  }

  private async requireActivePolicy(workspaceId: string) {
    const state = await this.deps.adapter.getWorkspaceEncryptionState(workspaceId);
    if (state.mode !== "encrypted_active") {
      throw new E1Error(
        E1_ERROR_CODES.AUTHORITY_CHANGED,
        `Workspace encryption mode is "${state.mode}"; writes are paused or unavailable`,
        409,
      );
    }
    return state;
  }

  private async handleThreadRead(body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext) {
    const channelId = asString(body.channelId) ?? asString(body.channel_id) ?? ctx.channelId;
    if (!channelId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "channelId is required", 422);
    const threadId = asString(body.threadId) ?? asString(body.thread_id) ?? ctx.threadId;
    const raw = await this.deps.adapter.listEncryptedMessages({
      workspaceId: ctx.workspaceId,
      channelId,
      threadId,
      limit: typeof body.limit === "number" ? body.limit : undefined,
    });

    const messages = [];
    for (const row of raw.messages) {
      const e1 = row.metadata?.e1;
      if (!e1 || e1.family !== "message" || !e1.m_event || !e1.container_b64url) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted message ${row.id} lacks valid E1 envelope`, 422);
      }
      const manifest = verifyWriteManifestEvent(e1.m_event);
      if (manifest.header.workspace_uuid !== ctx.workspaceId || manifest.header.channel_uuid !== channelId || manifest.header.record_uuid !== row.id) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted message ${row.id} manifest context mismatch`, 422);
      }
      // The bound thread is scope, not a server query hint: every row's SIGNED thread must equal it
      // (top-level only when unthreaded). Any other row fails the whole read before decryption.
      if (manifest.header.thread_uuid !== (threadId ?? "")) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted message ${row.id} is outside the bound thread`, 422);
      }
      const dec = await this.deps.custody.decryptContent({
        botPubkeyHex: ctx.botPubkeyHex,
        sessionId: ctx.sessionId,
        container_b64url: e1.container_b64url,
        mEvent: e1.m_event,
        expectedContext: {
          workspace_uuid: manifest.header.workspace_uuid,
          app_namespace: manifest.header.app_namespace,
          family: "message",
          record_uuid: row.id,
          revision_write_uuid: manifest.header.revision_write_uuid,
          purpose: "record",
          channel_uuid: channelId,
          thread_uuid: manifest.header.thread_uuid,
          scope_uuid: manifest.header.scope_uuid,
          parent_family: manifest.header.parent_family,
          parent_record_uuid: manifest.header.parent_record_uuid,
          thread_mode: manifest.header.thread_mode,
        },
        boundWorkspaceId: ctx.workspaceId,
        requireRecordAuthority: false, // Already authorized via live session tool boundary & NStack read ACL
        requireStructuredPayload: true,
      });
      const decoded = decodeMessagePayload(new Uint8Array(Buffer.from(dec.plaintext_base64, "base64")));
      messages.push({
        id: row.id,
        workspace_id: row.workspace_id,
        channel_id: row.channel_id,
        thread_id: row.thread_id ?? (manifest.header.thread_uuid || null),
        revision_write_uuid: manifest.header.revision_write_uuid,
        row_version: row.row_version ?? 1,
        author_pubkey: manifest.author_pubkey,
        created_at: row.created_at ?? null,
        body: decoded.body,
        mentions: decoded.mentions,
        thread_title: decoded.thread_title,
        metadata: decoded.metadata,
      });
    }
    return { ok: true, encrypted: true, complete: raw.complete ?? true, messages };
  }

  private async handleChatReply(body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext) {
    const channelId = asString(body.channelId) ?? asString(body.channel_id) ?? ctx.channelId;
    const replyBody = asString(body.body);
    if (!channelId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "channelId is required", 422);
    if (!replyBody) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "body is required", 422);
    const state = await this.requireActivePolicy(ctx.workspaceId);

    const mentioned = applyFlightDeckMentions(replyBody, body.mentions);
    if ("error" in mentioned) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, mentioned.error, 422);
    }
    const structuredMentions = toStructuredMentions(mentioned.metadata?.mentions);
    const notifyPubkeys = structuredMentions.filter((m) => m.type === "person").map((m) => npubToCanonicalHex(m.npub));
    const agentRecipients: E1InstructionRecipient[] = structuredMentions
      .filter((m) => m.type === "agent")
      .map((m) => ["agent", npubToCanonicalHex(m.npub), "explicit_mention", ""]);

    const threadId = asString(body.threadId) ?? asString(body.thread_id) ?? ctx.threadId;
    const createThread = !threadId || body.createThread === true || body.create_thread === true;
    const recordUuid = randomUuidV4();
    const effectiveThreadUuid = createThread ? randomUuidV4() : (threadId ?? "");
    const threadMode = createThread ? "root" : (threadId ? "reply" : "none");
    const operationUuid = randomUuidV4();
    const payloadBytes = encodeMessagePayload({
      body: mentioned.body,
      mentions: structuredMentions,
      thread_title: createThread ? (asString(body.thread_title) ?? "") : "",
      metadata: asObject(body.metadata),
    });

    const enc = await ctx.withBotSecretKey((botSecretKey) =>
      this.deps.custody.encryptAndSignWrite({
        botPubkeyHex: ctx.botPubkeyHex,
        botSecretKey,
        workspace_uuid: ctx.workspaceId,
        app_namespace: "flightdeck",
        family: "message",
        purpose: "record",
        record_uuid: recordUuid,
        operation_uuid: operationUuid,
        channel_uuid: channelId,
        thread_uuid: effectiveThreadUuid,
        scope_uuid: ctx.scopeId ?? "",
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: threadMode,
        operation: "create",
        notify_pubkeys: notifyPubkeys,
        ...(agentRecipients.length > 0 ? { instruction: { recipients: agentRecipients } } : {}),
        plaintextBase64: Buffer.from(payloadBytes).toString("base64"),
        boundWorkspaceId: ctx.workspaceId,
        nowSeconds: this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000),
      }),
    );

    const requestBody: Record<string, unknown> = {
      expected_policy_generation: state.generation,
      ...(state.membership_revision !== undefined ? { expected_membership_revision: state.membership_revision } : {}),
      ...(threadMode === "reply" ? { thread_id: effectiveThreadUuid } : {}),
      ...(threadMode === "root" ? { create_thread: true } : {}),
      e1: {
        m_event: enc.m_event,
        container_b64url: enc.container_b64url,
        ...(enc.i_event ? { i_event: enc.i_event } : {}),
      },
    };
    assertEncryptedNStackRequestBody("message", requestBody);

    const result = await this.deps.adapter.postEncryptedMessage({
      workspaceId: ctx.workspaceId,
      channelId,
      body: requestBody,
    });
    return {
      ok: true,
      encrypted: true,
      record_uuid: recordUuid,
      revision_write_uuid: enc.header.revision_write_uuid,
      operation_uuid: operationUuid,
      result,
    };
  }

  private async handleTaskCreate(body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext) {
    const channelId = asString(body.channelId) ?? asString(body.channel_id) ?? ctx.channelId;
    const title = asString(body.title);
    if (!channelId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "channelId is required", 422);
    if (!title) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "title is required", 422);
    const state = await this.requireActivePolicy(ctx.workspaceId);

    const taskState = asString(body.state) ?? "new";
    const threadId = asString(body.threadId) ?? asString(body.thread_id) ?? "";
    const recordUuid = randomUuidV4();
    const operationUuid = randomUuidV4();
    const payloadBytes = encodeTaskPayload({
      title,
      description: asString(body.description) ?? "",
      priority: asString(body.priority) ?? "sand",
      mentions: toStructuredMentions(body.mentions),
      metadata: asObject(body.metadata),
    });

    const enc = await ctx.withBotSecretKey((botSecretKey) =>
      this.deps.custody.encryptAndSignWrite({
        botPubkeyHex: ctx.botPubkeyHex,
        botSecretKey,
        workspace_uuid: ctx.workspaceId,
        app_namespace: "flightdeck",
        family: "task",
        purpose: "record",
        record_uuid: recordUuid,
        operation_uuid: operationUuid,
        channel_uuid: channelId,
        thread_uuid: threadId,
        scope_uuid: ctx.scopeId ?? "",
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: threadId ? "reply" : "none",
        operation: "create",
        plaintextBase64: Buffer.from(payloadBytes).toString("base64"),
        boundWorkspaceId: ctx.workspaceId,
        nowSeconds: this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000),
      }),
    );

    const requestBody: Record<string, unknown> = {
      state: taskState,
      ...(threadId ? { thread_id: threadId } : {}),
      expected_policy_generation: state.generation,
      ...(state.membership_revision !== undefined ? { expected_membership_revision: state.membership_revision } : {}),
      e1: {
        m_event: enc.m_event,
        container_b64url: enc.container_b64url,
      },
    };
    assertEncryptedNStackRequestBody("task", requestBody);

    const result = await this.deps.adapter.postEncryptedTask({
      workspaceId: ctx.workspaceId,
      channelId,
      body: requestBody,
    });
    return { ok: true, encrypted: true, record_uuid: recordUuid, revision_write_uuid: enc.header.revision_write_uuid, result };
  }

  private async handleTaskGet(body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext) {
    const taskId = asString(body.taskId) ?? asString(body.task_id) ?? ctx.taskId;
    if (!taskId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "taskId is required", 422);
    const { task } = await this.deps.adapter.getEncryptedTask({ workspaceId: ctx.workspaceId, taskId });
    const e1 = task.metadata?.e1;
    if (!e1 || e1.family !== "task" || !e1.m_event || !e1.container_b64url) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted task ${taskId} lacks valid E1 envelope`, 422);
    }
    const manifest = verifyWriteManifestEvent(e1.m_event);
    const dec = await this.deps.custody.decryptContent({
      botPubkeyHex: ctx.botPubkeyHex,
      sessionId: ctx.sessionId,
      container_b64url: e1.container_b64url,
      mEvent: e1.m_event,
      expectedContext: {
        workspace_uuid: manifest.header.workspace_uuid,
        app_namespace: manifest.header.app_namespace,
        family: "task",
        record_uuid: task.id,
        revision_write_uuid: manifest.header.revision_write_uuid,
        purpose: "record",
        channel_uuid: manifest.header.channel_uuid,
        thread_uuid: manifest.header.thread_uuid,
        scope_uuid: manifest.header.scope_uuid,
        parent_family: manifest.header.parent_family,
        parent_record_uuid: manifest.header.parent_record_uuid,
        thread_mode: manifest.header.thread_mode,
      },
      boundWorkspaceId: ctx.workspaceId,
      requireRecordAuthority: false,
      requireStructuredPayload: true,
    });
    const decoded = decodeTaskPayload(new Uint8Array(Buffer.from(dec.plaintext_base64, "base64")));
    return {
      ok: true,
      encrypted: true,
      task: {
        id: task.id,
        workspace_id: task.workspace_id,
        state: task.state,
        row_version: task.row_version,
        revision_write_uuid: manifest.header.revision_write_uuid,
        ...decoded,
      },
    };
  }

  private async handleTaskState(body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext) {
    const taskId = asString(body.taskId) ?? asString(body.task_id) ?? ctx.taskId;
    const nextState = asString(body.state);
    if (!taskId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "taskId is required", 422);
    if (!nextState) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "state is required", 422);
    const encState = await this.requireActivePolicy(ctx.workspaceId);

    const { task } = await this.deps.adapter.getEncryptedTask({ workspaceId: ctx.workspaceId, taskId });
    const e1 = task.metadata?.e1;
    if (!e1 || e1.family !== "task" || !e1.m_event || !e1.container_b64url) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted task ${taskId} lacks valid E1 envelope`, 422);
    }
    const prevManifest = verifyWriteManifestEvent(e1.m_event);
    const dec = await this.deps.custody.decryptContent({
      botPubkeyHex: ctx.botPubkeyHex,
      sessionId: ctx.sessionId,
      container_b64url: e1.container_b64url,
      mEvent: e1.m_event,
      expectedContext: {
        workspace_uuid: prevManifest.header.workspace_uuid,
        app_namespace: prevManifest.header.app_namespace,
        family: "task",
        record_uuid: task.id,
        revision_write_uuid: prevManifest.header.revision_write_uuid,
        purpose: "record",
        channel_uuid: prevManifest.header.channel_uuid,
        thread_uuid: prevManifest.header.thread_uuid,
        scope_uuid: prevManifest.header.scope_uuid,
        parent_family: prevManifest.header.parent_family,
        parent_record_uuid: prevManifest.header.parent_record_uuid,
        thread_mode: prevManifest.header.thread_mode,
      },
      boundWorkspaceId: ctx.workspaceId,
      requireRecordAuthority: false,
      requireStructuredPayload: true,
    });
    const decoded = decodeTaskPayload(new Uint8Array(Buffer.from(dec.plaintext_base64, "base64")));
    // Encrypted task PATCH takes no lease_token (NStack ENC-03 allowlist), so no edit lease is held.
    const payloadBytes = encodeTaskPayload(decoded);
    const enc = await ctx.withBotSecretKey((botSecretKey) =>
      this.deps.custody.encryptAndSignWrite({
        botPubkeyHex: ctx.botPubkeyHex,
        botSecretKey,
        workspace_uuid: ctx.workspaceId,
        app_namespace: prevManifest.header.app_namespace,
        family: "task",
        purpose: "record",
        record_uuid: task.id,
        channel_uuid: prevManifest.header.channel_uuid,
        thread_uuid: prevManifest.header.thread_uuid,
        scope_uuid: prevManifest.header.scope_uuid,
        parent_family: prevManifest.header.parent_family,
        parent_record_uuid: prevManifest.header.parent_record_uuid,
        thread_mode: prevManifest.header.thread_mode,
        operation: "update",
        previous_revision_id: prevManifest.header.revision_write_uuid,
        base_row_version: String(task.row_version),
        plaintextBase64: Buffer.from(payloadBytes).toString("base64"),
        boundWorkspaceId: ctx.workspaceId,
        nowSeconds: this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000),
      }),
    );

    const requestBody: Record<string, unknown> = {
      state: nextState,
      expected_policy_generation: encState.generation,
      ...(encState.membership_revision !== undefined ? { expected_membership_revision: encState.membership_revision } : {}),
      e1: {
        m_event: enc.m_event,
        container_b64url: enc.container_b64url,
      },
    };
    assertEncryptedNStackRequestBody("task", requestBody);

    const result = await this.deps.adapter.patchEncryptedTask({
      workspaceId: ctx.workspaceId,
      taskId,
      body: requestBody,
    });
    return { ok: true, encrypted: true, revision_write_uuid: enc.header.revision_write_uuid, result };
  }

  private async handleDocCreate(body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext) {
    const channelId = asString(body.channelId) ?? asString(body.channel_id) ?? ctx.channelId;
    const title = asString(body.title);
    if (!channelId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "channelId is required", 422);
    if (!title) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "title is required", 422);
    const encState = await this.requireActivePolicy(ctx.workspaceId);

    const rawBody = typeof body.body === "string" ? body.body : "";
    const docBodyJson = rawBody.trim().startsWith('{"format":"document_content_v1"')
      ? (parseDocumentContentV1(rawBody), rawBody)
      : buildDocumentContentV1(rawBody);
    const payloadBytes = encodeDocumentPayload({
      title,
      body: docBodyJson,
      mentions: toStructuredMentions(body.mentions),
      metadata: asObject(body.metadata),
    });

    const recordUuid = randomUuidV4();
    const enc = await ctx.withBotSecretKey((botSecretKey) =>
      this.deps.custody.encryptAndSignWrite({
        botPubkeyHex: ctx.botPubkeyHex,
        botSecretKey,
        workspace_uuid: ctx.workspaceId,
        app_namespace: "flightdeck",
        family: "document",
        purpose: "doc-body",
        record_uuid: recordUuid,
        channel_uuid: channelId,
        thread_uuid: "",
        scope_uuid: ctx.scopeId ?? "",
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: "none",
        operation: "create",
        plaintextBase64: Buffer.from(payloadBytes).toString("base64"),
        boundWorkspaceId: ctx.workspaceId,
        nowSeconds: this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000),
      }),
    );

    const containerBytes = decodeBase64Url(enc.container_b64url, { fieldName: "doc.container" });
    const uploaded = await this.deps.adapter.uploadEncryptedDocBody({
      workspaceId: ctx.workspaceId,
      bytes: containerBytes,
    });

    const requestBody: Record<string, unknown> = {
      expected_policy_generation: encState.generation,
      ...(encState.membership_revision !== undefined ? { expected_membership_revision: encState.membership_revision } : {}),
      e1: {
        m_event: enc.m_event,
        storage_object_id: uploaded.storage_object_id,
      },
    };
    assertEncryptedNStackRequestBody("document", requestBody);

    const result = await this.deps.adapter.postEncryptedDoc({
      workspaceId: ctx.workspaceId,
      channelId,
      body: requestBody,
    });
    return {
      ok: true,
      encrypted: true,
      record_uuid: recordUuid,
      revision_write_uuid: enc.header.revision_write_uuid,
      storage_object_id: uploaded.storage_object_id,
      result,
    };
  }

  private async handleDocGet(body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext) {
    const documentId = asString(body.documentId) ?? asString(body.document_id) ?? ctx.documentId;
    if (!documentId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "documentId is required", 422);
    const { doc } = await this.deps.adapter.getEncryptedDoc({ workspaceId: ctx.workspaceId, documentId });
    const e1 = doc.metadata?.e1;
    if (!e1 || e1.family !== "document" || !e1.m_event || !e1.storage_object_id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted document ${documentId} lacks valid E1 envelope`, 422);
    }
    const manifest = verifyWriteManifestEvent(e1.m_event);
    const containerBytes = await this.deps.adapter.downloadEncryptedDocBody({
      workspaceId: ctx.workspaceId,
      documentId,
      revisionWriteUuid: manifest.header.revision_write_uuid,
      storageObjectId: e1.storage_object_id,
    });
    const dec = await this.deps.custody.decryptContent({
      botPubkeyHex: ctx.botPubkeyHex,
      sessionId: ctx.sessionId,
      container_b64url: encodeBase64Url(containerBytes),
      mEvent: e1.m_event,
      expectedContext: {
        workspace_uuid: manifest.header.workspace_uuid,
        app_namespace: manifest.header.app_namespace,
        family: "document",
        record_uuid: doc.id,
        revision_write_uuid: manifest.header.revision_write_uuid,
        purpose: "doc-body",
        channel_uuid: manifest.header.channel_uuid,
        thread_uuid: manifest.header.thread_uuid,
        scope_uuid: manifest.header.scope_uuid,
        parent_family: manifest.header.parent_family,
        parent_record_uuid: manifest.header.parent_record_uuid,
        thread_mode: manifest.header.thread_mode,
      },
      boundWorkspaceId: ctx.workspaceId,
      requireRecordAuthority: false,
      requireStructuredPayload: true,
    });
    const decoded = decodeDocumentPayload(new Uint8Array(Buffer.from(dec.plaintext_base64, "base64")));
    const contentV1 = parseDocumentContentV1(decoded.body);
    return {
      ok: true,
      encrypted: true,
      doc: {
        id: doc.id,
        workspace_id: doc.workspace_id,
        row_version: doc.row_version,
        revision_write_uuid: manifest.header.revision_write_uuid,
        title: decoded.title,
        mentions: decoded.mentions,
        metadata: decoded.metadata,
      },
      body_text: typeof contentV1.content_model.content === "string" ? contentV1.content_model.content : "",
      body_json: decoded.body,
    };
  }

  private async handleDocUpdate(body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext) {
    const documentId = asString(body.documentId) ?? asString(body.document_id) ?? ctx.documentId;
    if (!documentId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "documentId is required", 422);
    const encState = await this.requireActivePolicy(ctx.workspaceId);

    const { doc } = await this.deps.adapter.getEncryptedDoc({ workspaceId: ctx.workspaceId, documentId });
    const e1 = doc.metadata?.e1;
    if (!e1 || e1.family !== "document" || !e1.m_event || !e1.storage_object_id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted document ${documentId} lacks valid E1 envelope`, 422);
    }
    const prevManifest = verifyWriteManifestEvent(e1.m_event);
    const prevBytes = await this.deps.adapter.downloadEncryptedDocBody({
      workspaceId: ctx.workspaceId,
      documentId,
      revisionWriteUuid: prevManifest.header.revision_write_uuid,
      storageObjectId: e1.storage_object_id,
    });
    const prevDec = await this.deps.custody.decryptContent({
      botPubkeyHex: ctx.botPubkeyHex,
      sessionId: ctx.sessionId,
      container_b64url: encodeBase64Url(prevBytes),
      mEvent: e1.m_event,
      expectedContext: {
        workspace_uuid: prevManifest.header.workspace_uuid,
        app_namespace: prevManifest.header.app_namespace,
        family: "document",
        record_uuid: doc.id,
        revision_write_uuid: prevManifest.header.revision_write_uuid,
        purpose: "doc-body",
        channel_uuid: prevManifest.header.channel_uuid,
        thread_uuid: prevManifest.header.thread_uuid,
        scope_uuid: prevManifest.header.scope_uuid,
        parent_family: prevManifest.header.parent_family,
        parent_record_uuid: prevManifest.header.parent_record_uuid,
        thread_mode: prevManifest.header.thread_mode,
      },
      boundWorkspaceId: ctx.workspaceId,
      requireRecordAuthority: false,
      requireStructuredPayload: true,
    });
    const prevDecoded = decodeDocumentPayload(new Uint8Array(Buffer.from(prevDec.plaintext_base64, "base64")));
    const lease = await this.deps.adapter.acquireEditLease({
      workspaceId: ctx.workspaceId,
      entityType: "doc",
      entityId: documentId,
    });

    const nextBodyRaw = typeof body.body === "string" ? body.body : null;
    const nextDocBodyJson = nextBodyRaw === null
      ? prevDecoded.body
      : (nextBodyRaw.trim().startsWith('{"format":"document_content_v1"')
        ? (parseDocumentContentV1(nextBodyRaw), nextBodyRaw)
        : buildDocumentContentV1(nextBodyRaw));
    const payloadBytes = encodeDocumentPayload({
      title: asString(body.title) ?? prevDecoded.title,
      body: nextDocBodyJson,
      mentions: body.mentions !== undefined ? toStructuredMentions(body.mentions) : prevDecoded.mentions,
      metadata: body.metadata !== undefined ? asObject(body.metadata) : prevDecoded.metadata,
    });

    const enc = await ctx.withBotSecretKey((botSecretKey) =>
      this.deps.custody.encryptAndSignWrite({
        botPubkeyHex: ctx.botPubkeyHex,
        botSecretKey,
        workspace_uuid: ctx.workspaceId,
        app_namespace: prevManifest.header.app_namespace,
        family: "document",
        purpose: "doc-body",
        record_uuid: doc.id,
        channel_uuid: prevManifest.header.channel_uuid,
        thread_uuid: prevManifest.header.thread_uuid,
        scope_uuid: prevManifest.header.scope_uuid,
        parent_family: prevManifest.header.parent_family,
        parent_record_uuid: prevManifest.header.parent_record_uuid,
        thread_mode: prevManifest.header.thread_mode,
        operation: "update",
        previous_revision_id: prevManifest.header.revision_write_uuid,
        base_row_version: String(doc.row_version),
        plaintextBase64: Buffer.from(payloadBytes).toString("base64"),
        boundWorkspaceId: ctx.workspaceId,
        nowSeconds: this.deps.nowSeconds ? this.deps.nowSeconds() : Math.floor(Date.now() / 1000),
      }),
    );

    const containerBytes = decodeBase64Url(enc.container_b64url, { fieldName: "doc.container" });
    const uploaded = await this.deps.adapter.uploadEncryptedDocBody({
      workspaceId: ctx.workspaceId,
      bytes: containerBytes,
    });

    const requestBody: Record<string, unknown> = {
      lease_token: lease.lease_token,
      expected_policy_generation: encState.generation,
      ...(encState.membership_revision !== undefined ? { expected_membership_revision: encState.membership_revision } : {}),
      e1: {
        m_event: enc.m_event,
        storage_object_id: uploaded.storage_object_id,
      },
    };
    assertEncryptedNStackRequestBody("document", requestBody);

    const result = await this.deps.adapter.patchEncryptedDoc({
      workspaceId: ctx.workspaceId,
      documentId,
      body: requestBody,
    });
    return {
      ok: true,
      encrypted: true,
      revision_write_uuid: enc.header.revision_write_uuid,
      storage_object_id: uploaded.storage_object_id,
      result,
    };
  }
}
