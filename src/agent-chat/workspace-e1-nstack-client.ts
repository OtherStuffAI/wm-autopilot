import type { Event } from "nostr-tools";
import { E1_ERROR_CODES, E1Error, decodeBase64Url } from "../crypto/workspace-e1.ts";
import type {
  NStackE1RawDocRow,
  NStackE1RawMessageRow,
  NStackE1RawTaskRow,
  WorkspaceE1NStackAdapter,
} from "../flightdeck-pg/workspace-e1-tools";
import { buildFlightDeckPgUrl, fetchPgRequest, signFlightDeckPgBotRequest } from "./tower-client";
import type { RuntimeBotIdentity } from "./types";
import type {
  E1AuthorityCheckContext,
  E1EncryptedReplyReceipt,
  E1EncryptedReplyRequest,
  E1HydratedRevision,
  WorkspaceE1DispatchTransport,
} from "./workspace-e1-dispatch";
import type { E1OpaqueDispatchRef } from "./workspace-e1-execution-store";

/**
 * Concrete NStack ENC-03 client for one Flight Deck subscription, signed as that subscription's bot
 * through the existing Tower transport. Implements the dispatcher transport, the typed tool adapter
 * and the min-ref instruction poll. It only moves ciphertext, signed events and opaque ids.
 */

export interface E1TowerContext {
  backendConnectionId?: string | null;
  subscriptionId?: string | null;
  backendBaseUrl: string;
  appNpub: string;
  botIdentity: RuntimeBotIdentity;
}

export interface E1EncryptionState {
  mode: string;
  policy_generation: number;
  policy_event_id: string | null;
  active_epoch: number | null;
  epoch_event_id: string | null;
  key_id: string | null;
  membership_revision: number;
  current_member_pubkeys: string[];
}

export interface E1MinRefInstruction {
  instruction_uuid: string;
  family: string;
  record_id: string;
  revision_write_uuid: string;
  channel_id: string;
  scope_id: string | null;
  thread_id: string | null;
  content_digest: string;
  author_pubkey: string;
  i_event: Event;
  m_event: Event;
  container_ref: { kind: "inline" | "storage_object"; storage_object_id?: string };
}

export class E1TowerHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const BASE = "/api/v4/flightdeck-pg";

function enc(value: string): string {
  return encodeURIComponent(value);
}

function toNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

export class WorkspaceE1NStackClient implements WorkspaceE1DispatchTransport, WorkspaceE1NStackAdapter {
  constructor(private readonly context: E1TowerContext, private readonly fetchTimeoutMs = 15_000) {}

  // ---- generic signed transport -------------------------------------------------------------

  private async request(method: string, path: string, options: { query?: Record<string, string | number | null | undefined>; body?: unknown } = {}): Promise<{ status: number; json: any }> {
    const url = buildFlightDeckPgUrl(this.context.backendBaseUrl, path, options.query ?? {});
    const bodyText = options.body === undefined ? undefined : JSON.stringify(options.body);
    const authorization = await signFlightDeckPgBotRequest({
      backendConnectionId: this.context.backendConnectionId,
      subscriptionId: this.context.subscriptionId,
      botIdentity: this.context.botIdentity,
      url,
      method,
      ...(bodyText !== undefined ? { body: bodyText } : {}),
    });
    const response = await fetchPgRequest(this.context, url, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: authorization,
        "x-flightdeck-pg-app-npub": this.context.appNpub,
        ...(bodyText !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(bodyText !== undefined ? { body: bodyText } : {}),
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    });
    const json = await response.json().catch(() => null) as any;
    if (!response.ok) {
      const code = typeof json?.code === "string" ? json.code : `http_${response.status}`;
      throw new E1TowerHttpError(response.status, code, typeof json?.error === "string" ? json.error : `NStack request failed (${response.status})`);
    }
    return { status: response.status, json };
  }

  // ---- governance / dispatch ------------------------------------------------------------------

  async getEncryptionState(workspaceId: string): Promise<E1EncryptionState> {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(workspaceId)}/encryption/state`);
    return {
      mode: typeof json?.mode === "string" ? json.mode : "unknown",
      policy_generation: toNumber(json?.policy_generation),
      policy_event_id: typeof json?.policy_event_id === "string" ? json.policy_event_id : null,
      active_epoch: json?.active_epoch === null || json?.active_epoch === undefined ? null : toNumber(json.active_epoch),
      epoch_event_id: typeof json?.epoch_event_id === "string" ? json.epoch_event_id : null,
      key_id: typeof json?.key_id === "string" ? json.key_id : null,
      membership_revision: toNumber(json?.membership_revision),
      current_member_pubkeys: Array.isArray(json?.current_member_pubkeys) ? json.current_member_pubkeys.filter((p: unknown) => typeof p === "string") : [],
    };
  }

  /** Tower-wide capability list; `null` when the service does not publish one (unknown, never "standard"). */
  async getServiceCapabilities(): Promise<string[] | null> {
    const { json } = await this.request("GET", `${BASE}/service`);
    return Array.isArray(json?.capabilities) ? json.capabilities.filter((c: unknown) => typeof c === "string") : null;
  }

  /** One page of admitted min-refs for this bot; `next_cursor` is opaque and never parsed locally. */
  async listAdmittedInstructionsPage(workspaceId: string, page: { limit: number; cursor: string | null }): Promise<{ instructions: E1MinRefInstruction[]; next_cursor: string | null }> {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(workspaceId)}/encryption/instructions`, {
      query: { limit: page.limit, cursor: page.cursor },
    });
    const items = Array.isArray(json?.instructions) ? json.instructions : [];
    const next = typeof json?.next_cursor === "string" && json.next_cursor.length > 0 && json.next_cursor.length <= 2048 ? json.next_cursor : null;
    return { instructions: items.filter((item: any) => item?.status === "admitted" && item?.i_event && item?.m_event), next_cursor: next };
  }

  /** Signed epoch/policy chain from the atomic state read (verified by the keyring, never trusted here). */
  async getEncryptionStateEvents(workspaceId: string): Promise<{ epochs: Event[]; policyEvent: Event | null; policies: Event[] }> {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(workspaceId)}/encryption/state`);
    return {
      epochs: Array.isArray(json?.epochs) ? json.epochs : [],
      policyEvent: json?.policy_event ?? null,
      policies: Array.isArray(json?.policies) ? json.policies.filter((p: any) => p && typeof p.id === "string") : [],
    };
  }

  /** Invite anchor visible to this bot (requires live membership; NStack returns 404 otherwise). */
  async getInviteAnchor(workspaceId: string, anchorEventId: string): Promise<Event> {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(workspaceId)}/encryption/invite-anchors/${enc(anchorEventId)}`);
    if (!json?.anchor_event?.id) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Invite anchor response has no event", 422);
    return json.anchor_event as Event;
  }

  /** Posts an exact signed recipient proof; NStack replays an identical event idempotently. */
  async postRecipientProof(workspaceId: string, proofEvent: Event): Promise<void> {
    await this.request("POST", `${BASE}/workspaces/${enc(workspaceId)}/encryption/recipient-proofs`, { body: { proof_event: proofEvent } });
  }

  /** Key grants addressed to this bot (`role=recipient`). */
  async listRecipientGrants(workspaceId: string): Promise<Event[]> {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(workspaceId)}/encryption/grants`, { query: { role: "recipient" } });
    const grants = Array.isArray(json?.grants) ? json.grants : [];
    return grants.map((g: any) => g?.grant_event ?? g).filter((g: any) => g && typeof g.id === "string");
  }

  async hydrateRevision(ref: Pick<E1OpaqueDispatchRef, "workspace_uuid" | "family" | "record_uuid" | "revision_write_uuid" | "channel_uuid" | "thread_uuid" | "content_digest" | "m_event" | "i_event" | "container_b64url" | "storage_object_id">): Promise<E1HydratedRevision> {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(ref.workspace_uuid)}/encryption/revisions/${enc(ref.family)}/${enc(ref.record_uuid)}`);
    const revisions: any[] = Array.isArray(json?.revisions) ? json.revisions : [];
    const revision = revisions.find((r) => r?.revision_write_uuid === ref.revision_write_uuid);
    if (!revision) throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Exact encrypted revision is not readable", 409);
    if (revision.content_digest !== ref.content_digest || revision.m_event?.id !== ref.m_event.id) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Hydrated revision does not match the dispatched M event", 422);
    }
    let containerBytes: Uint8Array;
    if (typeof revision.container_b64url === "string") {
      containerBytes = decodeBase64Url(revision.container_b64url, { fieldName: "container_b64url" });
    } else if (typeof revision.storage_object_id === "string") {
      containerBytes = await this.downloadEncryptedDocBody({
        workspaceId: ref.workspace_uuid, documentId: ref.record_uuid, revisionWriteUuid: ref.revision_write_uuid, storageObjectId: revision.storage_object_id,
      });
    } else {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted revision has no container", 422);
    }
    const state = await this.getEncryptionState(ref.workspace_uuid);
    return {
      workspace_uuid: ref.workspace_uuid,
      family: ref.family,
      record_uuid: ref.record_uuid,
      revision_write_uuid: ref.revision_write_uuid,
      channel_uuid: typeof revision.channel_id === "string" ? revision.channel_id : ref.channel_uuid,
      thread_uuid: typeof revision.thread_id === "string" ? revision.thread_id : ref.thread_uuid,
      scope_uuid: typeof revision.scope_id === "string" ? revision.scope_id : "",
      m_event: revision.m_event as Event,
      i_event: ref.i_event,
      container_bytes: containerBytes,
      current_policy_generation: String(state.policy_generation),
    };
  }

  /**
   * Live authority: workspace still encrypted_active at exactly the instruction generation, the
   * author and this bot are current members, and the exact revision is still readable by the bot
   * (NStack enforces live channel/doc/task read ACL on the revisions route).
   */
  async checkCurrentAuthority(ctx: E1AuthorityCheckContext): Promise<boolean> {
    try {
      const state = await this.getEncryptionState(ctx.workspace_uuid);
      if (state.mode !== "encrypted_active") return false;
      // Exactly the instruction's generation (I[17]): a roll or other policy change after admission refuses a pre-change
      // instruction; a generation the server has not reached is a rollback. A resend carries the generation it was signed at.
      if (state.policy_generation !== toNumber(ctx.policy_generation)) return false;
      if (!state.current_member_pubkeys.includes(ctx.author_pubkey) || !state.current_member_pubkeys.includes(ctx.bot_pubkey)) return false;
      const { json } = await this.request("GET", `${BASE}/workspaces/${enc(ctx.workspace_uuid)}/encryption/revisions/${enc(ctx.family)}/${enc(ctx.record_uuid)}`);
      return Array.isArray(json?.revisions) && json.revisions.some((r: any) => r?.revision_write_uuid === ctx.revision_write_uuid);
    } catch (error) {
      if (error instanceof E1TowerHttpError && (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  }

  async lookupWriteReceipt(input: { workspace_uuid: string; author_pubkey: string; operation_uuid: string }): Promise<E1EncryptedReplyReceipt | null> {
    try {
      const { json } = await this.request("GET", `${BASE}/workspaces/${enc(input.workspace_uuid)}/encryption/receipts/${enc(input.operation_uuid)}`);
      const receipt = json?.content_receipt;
      if (!receipt?.record_uuid) return null;
      return { record_id: receipt.record_uuid, revision_write_uuid: receipt.revision_write_uuid, operation_uuid: receipt.operation_uuid, replayed: true };
    } catch (error) {
      // 404 proves absence for this author; 403 does not (lost ACL), so it stays uncertain upstream.
      if (error instanceof E1TowerHttpError && error.status === 404) return null;
      throw error;
    }
  }

  async publishEncryptedReply(request: E1EncryptedReplyRequest): Promise<E1EncryptedReplyReceipt> {
    const { json } = await this.request("POST", `${BASE}/workspaces/${enc(request.workspace_uuid)}/channels/${enc(request.channel_uuid)}/messages`, {
      body: {
        expected_policy_generation: request.expected_policy_generation,
        ...(request.create_thread ? { create_thread: true } : request.thread_uuid ? { thread_id: request.thread_uuid } : {}),
        e1: { m_event: request.e1.m_event, container_b64url: request.e1.container_b64url },
      },
    });
    const receipt = json?.e1_receipts?.content;
    if (!receipt?.record_uuid) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "NStack write returned no content receipt", 422);
    return { record_id: receipt.record_uuid, revision_write_uuid: receipt.revision_write_uuid, operation_uuid: receipt.operation_uuid, replayed: receipt.replayed === true };
  }

  // ---- typed tool adapter ---------------------------------------------------------------------

  async getWorkspaceEncryptionState(workspaceId: string) {
    const state = await this.getEncryptionState(workspaceId);
    const mode = state.mode === "encrypted_active" || state.mode === "encrypted_paused" ? state.mode : "standard";
    return { mode, generation: state.policy_generation, active_epoch: state.active_epoch ?? 0, key_id: state.key_id ?? "", membership_revision: state.membership_revision } as const;
  }

  async listEncryptedMessages(input: { workspaceId: string; channelId: string; threadId?: string | null; limit?: number }) {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(input.workspaceId)}/channels/${enc(input.channelId)}/messages`, {
      query: { thread_id: input.threadId ?? null, limit: Math.min(Math.max(input.limit ?? 50, 1), 200) },
    });
    return { messages: (Array.isArray(json?.messages) ? json.messages : []) as NStackE1RawMessageRow[], complete: json?.next_cursor == null };
  }

  async postEncryptedMessage(input: { workspaceId: string; channelId: string; body: Record<string, unknown> }) {
    const { json } = await this.request("POST", `${BASE}/workspaces/${enc(input.workspaceId)}/channels/${enc(input.channelId)}/messages`, { body: input.body });
    return { message: json?.message as NStackE1RawMessageRow, e1_receipts: json?.e1_receipts };
  }

  async postEncryptedTask(input: { workspaceId: string; channelId: string; body: Record<string, unknown> }) {
    const { json } = await this.request("POST", `${BASE}/workspaces/${enc(input.workspaceId)}/channels/${enc(input.channelId)}/tasks`, { body: input.body });
    return { task: json?.task as NStackE1RawTaskRow, e1_receipts: json?.e1_receipts };
  }

  async getEncryptedTask(input: { workspaceId: string; taskId: string }) {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(input.workspaceId)}/tasks/${enc(input.taskId)}`);
    return { task: json?.task as NStackE1RawTaskRow };
  }

  async patchEncryptedTask(input: { workspaceId: string; taskId: string; body: Record<string, unknown> }) {
    const { json } = await this.request("PATCH", `${BASE}/workspaces/${enc(input.workspaceId)}/tasks/${enc(input.taskId)}`, { body: input.body });
    return { task: json?.task as NStackE1RawTaskRow, e1_receipts: json?.e1_receipts };
  }

  async acquireEditLease(input: { workspaceId: string; entityType: "task" | "doc"; entityId: string }) {
    const { json } = await this.request("POST", `${BASE}/workspaces/${enc(input.workspaceId)}/edit-leases/acquire`, {
      body: { entity_type: input.entityType === "doc" ? "document" : "task", entity_id: input.entityId },
    });
    const token = json?.lease_token ?? json?.lease?.lease_token;
    if (typeof token !== "string") throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "NStack returned no edit lease", 422);
    return { lease_token: token };
  }

  async uploadEncryptedDocBody(): Promise<{ storage_object_id: string }> {
    // Encrypted document writes are not reachable from the restricted executor in this pilot stage.
    throw new E1Error(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, "Encrypted document body upload is not enabled in this pilot stage", 409);
  }

  /** Live-tested contract: `/docs/:docId/body` returns JSON with base64 container bytes for the exact revision. */
  async downloadEncryptedDocBody(input: { workspaceId: string; documentId: string; revisionWriteUuid: string; storageObjectId: string }): Promise<Uint8Array> {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(input.workspaceId)}/docs/${enc(input.documentId)}/body`, {
      query: { revision_write_uuid: input.revisionWriteUuid },
    });
    const body = json?.body;
    if (body?.encoding !== "base64" || typeof body.base64_data !== "string") {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted document body response is not base64 container bytes", 422);
    }
    if (typeof body.object_id === "string" && body.object_id !== input.storageObjectId) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted document body does not match the signed revision storage object", 422);
    }
    const bytes = new Uint8Array(Buffer.from(body.base64_data, "base64"));
    if (bytes.length === 0) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted document body is empty", 422);
    return bytes;
  }

  async postEncryptedDoc(input: { workspaceId: string; channelId: string; body: Record<string, unknown> }) {
    const { json } = await this.request("POST", `${BASE}/workspaces/${enc(input.workspaceId)}/channels/${enc(input.channelId)}/docs`, { body: input.body });
    return { doc: json?.doc as NStackE1RawDocRow, e1_receipts: json?.e1_receipts };
  }

  async getEncryptedDoc(input: { workspaceId: string; documentId: string }) {
    const { json } = await this.request("GET", `${BASE}/workspaces/${enc(input.workspaceId)}/docs/${enc(input.documentId)}`);
    return { doc: json?.doc as NStackE1RawDocRow };
  }

  async patchEncryptedDoc(input: { workspaceId: string; documentId: string; body: Record<string, unknown> }) {
    const { json } = await this.request("PATCH", `${BASE}/workspaces/${enc(input.workspaceId)}/docs/${enc(input.documentId)}`, { body: input.body });
    return { doc: json?.doc as NStackE1RawDocRow, e1_receipts: json?.e1_receipts };
  }
}
