import { createHash } from "node:crypto";
import type { Event } from "nostr-tools";
import {
  E1_ERROR_CODES,
  E1_MAX_INSTRUCTION_FUTURE_SKEW_SECONDS,
  E1Error,
  assertHex64,
  assertValidJString,
  buildInstructionManifestJ,
  buildWriteManifestJ,
  canonicalizeAttachmentRefs,
  canonicalizeInstructionRecipients,
  canonicalizeNotifyPubkeys,
  decodeBase64Url,
  encodeBase64Url,
  encodeJ,
  extractVisibleAgentMentionPubkeys,
  headerToJ,
  hexToBytes,
  isValidUuid,
  parseE1Container,
  parseInstructionEvent,
  randomUuidV4,
  signE1Event,
  verifyInstructionEvent,
  verifyInviteAnchorEvent,
  verifyKeyGrantOuterEvent,
  verifyWriteManifestEvent,
  type E1AddressingContext,
  type E1AttachmentRef,
  type E1ContentHeader,
  type E1EpochChainLink,
  type E1ExecutionClaimRecord,
  type E1ExecutionClaimRequest,
  type E1ExecutionClaimResult,
  type E1ExecutionContext,
  type E1ExecutionDecision,
  type E1ExpectedContentContext,
  type E1GrantTrust,
  type E1InstructionManifest,
  type E1InstructionRecipient,
  type E1WriteManifest,
  type E1WriteOperation,
} from "../crypto/workspace-e1.ts";
import { E1WorkspaceKeyring, type WorkspaceKeyringPublicStatus } from "../crypto/workspace-e1-keyring.ts";
import {
  assertE1PilotFamily,
  decodePilotPayload,
  purposeForPilotFamily,
} from "../crypto/e1-private-payloads.ts";
import { reservedNip44PlaintextError } from "./reserved-event-policy.ts";
import { redactEncryptedErrorText } from "./encrypted-session-policy.ts";
import type { WorkspaceE1ProtectedStatePersistence } from "./workspace-e1-protected-state.ts";

export interface E1RecordReadAuthorityInput {
  botPubkeyHex: string;
  sessionId?: string;
  workspaceUuid: string;
  family: string;
  recordUuid: string;
  revisionWriteUuid: string;
  channelUuid: string;
  threadUuid: string;
  mEvent: Event;
}

export type E1RecordReadAuthorityChecker = (
  input: E1RecordReadAuthorityInput,
) => boolean | Promise<boolean>;

export interface WorkspaceE1CustodyIsolation {
  processIsolated: boolean;
  strongShellIsolationSupported: boolean;
  genericShellBlocked: boolean;
}

/**
 * Broker-owned E1 workspace key custody and typed operations (ENC-04/09; Opus F3, F8, N3, B5).
 *
 * - Internal keyrings live strictly inside `#keyringByBotPubkey` (real private field).
 * - ZERO key getter or key export methods exist.
 * - `toJSON()` and Node inspect hooks emit public non-secret status only.
 * - Errors are redacted so key bytes, plaintexts, and wrapped blobs never leak.
 * - `processIsolated === false` (`strongShellIsolationSupported: false`) is paired with
 *   enforceable shell/unsafe-tool denial in `encrypted-session-policy.ts` (`genericShellBlocked: true`).
 */
export class WorkspaceE1BrokerCustody {
  readonly #keyringByBotPubkey = new Map<string, E1WorkspaceKeyring>();
  readonly #blockedGrantCiphertextDigests = new Set<string>();
  readonly #protectedState: WorkspaceE1ProtectedStatePersistence | null;
  readonly #authorizeRecordRead: E1RecordReadAuthorityChecker | null;
  readonly processIsolated: boolean;

  constructor(opts: {
    processIsolated?: boolean;
    protectedState?: WorkspaceE1ProtectedStatePersistence | null;
    authorizeRecordRead?: E1RecordReadAuthorityChecker | null;
  } = {}) {
    this.processIsolated = opts.processIsolated === true;
    this.#protectedState = opts.protectedState ?? null;
    this.#authorizeRecordRead = opts.authorizeRecordRead ?? null;
  }

  get custodyIsolation(): WorkspaceE1CustodyIsolation {
    return {
      processIsolated: this.processIsolated,
      strongShellIsolationSupported: this.processIsolated,
      genericShellBlocked: !this.processIsolated,
    };
  }

  toJSON(): Record<string, unknown> {
    const bots: Record<string, Record<string, WorkspaceKeyringPublicStatus>> = {};
    for (const [botPubkey, ring] of this.#keyringByBotPubkey.entries()) {
      bots[botPubkey] = ring.toJSON();
    }
    return {
      custodyIsolation: this.custodyIsolation,
      bots,
    };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): Record<string, unknown> {
    return this.toJSON();
  }

  #getKeyring(botPubkeyHex: string): E1WorkspaceKeyring {
    let ring = this.#keyringByBotPubkey.get(botPubkeyHex);
    if (!ring) {
      ring = new E1WorkspaceKeyring();
      this.#keyringByBotPubkey.set(botPubkeyHex, ring);
    }
    return ring;
  }

  registerGrantCiphertext(ciphertext: string): void {
    const digest = createHash("sha256").update(ciphertext, "utf8").digest("hex");
    this.#blockedGrantCiphertextDigests.add(digest);
  }

  isBlockedGrantCiphertext(ciphertext: string): boolean {
    const digest = createHash("sha256").update(ciphertext, "utf8").digest("hex");
    return this.#blockedGrantCiphertextDigests.has(digest);
  }

  hasWorkspaceCustody(botPubkeyHex: string, workspaceUuid: string): boolean {
    const ring = this.#keyringByBotPubkey.get(botPubkeyHex);
    if (!ring) return false;
    const status = ring.getWorkspaceStatus(workspaceUuid);
    return status.held_epochs.length > 0 || (status.mode !== "standard" && status.mode !== "uninitialized");
  }

  hasAnyWorkspaceCustody(workspaceUuid: string): boolean {
    for (const ring of this.#keyringByBotPubkey.values()) {
      const status = ring.getWorkspaceStatus(workspaceUuid);
      if (status.held_epochs.length > 0 || (status.mode !== "standard" && status.mode !== "uninitialized")) return true;
    }
    return false;
  }

  getStatus(botPubkeyHex: string, workspaceUuid: string) {
    const ring = this.#getKeyring(botPubkeyHex);
    return {
      ...ring.getWorkspaceStatus(workspaceUuid),
      custodyIsolation: this.custodyIsolation,
    };
  }

  /** Locks and zeroizes all held epoch key bytes in memory for the given bot (or all bots). */
  lock(botPubkeyHex?: string): { locked: true; custodyIsolation: WorkspaceE1CustodyIsolation } {
    if (botPubkeyHex) {
      this.#keyringByBotPubkey.get(botPubkeyHex)?.lock();
      this.#keyringByBotPubkey.delete(botPubkeyHex);
    } else {
      for (const ring of this.#keyringByBotPubkey.values()) {
        ring.lock();
      }
      this.#keyringByBotPubkey.clear();
    }
    return { locked: true, custodyIsolation: this.custodyIsolation };
  }

  /**
   * Restores custody after restart from the keyring's native protected state. The keyring verifies
   * binding, payload, rollback and forks; `minimumPolicyGeneration` must be a verified local pin.
   * Any failure wipes this bot's in-memory custody (fail closed).
   */
  async restoreProtectedState(input: {
    botPubkeyHex: string;
    workspaceUuid: string;
    minimumPolicyGeneration?: number;
  }) {
    const persistence = this.#protectedState;
    if (!persistence) {
      throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, "Protected state store is not configured", 409);
    }
    const blob = persistence.load(input.botPubkeyHex, input.workspaceUuid);
    if (!blob) throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, "No protected state for this workspace", 409);
    const ring = this.#getKeyring(input.botPubkeyHex);
    ring.unlock();
    try {
      const status = await ring.importProtectedState({
        blob,
        workspace_uuid: input.workspaceUuid,
        protector: persistence.protector,
        binding: persistence.binding(input.botPubkeyHex),
        ...(input.minimumPolicyGeneration ? { minimumPolicyGeneration: input.minimumPolicyGeneration } : {}),
      });
      return { ...status, custodyIsolation: this.custodyIsolation };
    } catch (error) {
      ring.lock();
      this.#keyringByBotPubkey.delete(input.botPubkeyHex);
      throw this.#redactError(error);
    }
  }

  /** Persists verified custody durably; on failure custody is wiped so no unrecoverable state runs. */
  async #persist(botPubkeyHex: string, workspaceUuid: string): Promise<void> {
    const persistence = this.#protectedState;
    if (!persistence) return;
    const ring = this.#getKeyring(botPubkeyHex);
    try {
      const blob = await ring.exportProtectedState({
        workspace_uuid: workspaceUuid,
        protector: persistence.protector,
        binding: persistence.binding(botPubkeyHex),
      });
      persistence.save(botPubkeyHex, workspaceUuid, blob);
    } catch (error) {
      ring.lock();
      this.#keyringByBotPubkey.delete(botPubkeyHex);
      throw error;
    }
  }

  /** Bot/workspace pairs with persisted protected state (boot restore). */
  listProtectedState(): Array<{ botPubkeyHex: string; workspaceUuid: string }> {
    return this.#protectedState?.list() ?? [];
  }

  /**
   * Opus N3: dedicated typed `sign_recipient_proof` operation.
   * Validates the supplied `nstack-invite-anchor-v1` and signs ONLY a matching
   * `kind 9340` `nstack-recipient-proof-v1` event as the bot identity (never owner).
   */
  async signRecipientProof(input: {
    botPubkeyHex: string;
    botSecretKey: Uint8Array;
    anchorEvent: Event;
    inviteSecretHex?: string;
    boundWorkspaceId?: string | null;
    nowSeconds?: number;
  }): Promise<{ event: Event; recipientPubkey: string }> {
    let inviteSecret: Uint8Array | undefined;
    try {
      const anchor = verifyInviteAnchorEvent(input.anchorEvent);
      if (input.boundWorkspaceId && anchor.workspace_uuid !== input.boundWorkspaceId) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, "Invite anchor workspace does not match bound session workspace", 409);
      }
      if (anchor.anchor_mode === "known_recipient" && anchor.recipient_pubkey !== input.botPubkeyHex) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, "Invite anchor targets a different recipient pubkey", 409);
      }
      const ring = this.#getKeyring(input.botPubkeyHex);
      inviteSecret = input.inviteSecretHex ? hexToBytes(input.inviteSecretHex) : undefined;
      const event = await ring.signRecipientProof({
        anchorEvent: input.anchorEvent,
        recipientSecretKey: input.botSecretKey,
        inviteSecret,
        createdAt: input.nowSeconds,
      });
      return { event, recipientPubkey: input.botPubkeyHex };
    } catch (error) {
      throw this.#redactError(error, input.inviteSecretHex ? [input.inviteSecretHex] : []);
    } finally {
      inviteSecret?.fill(0);
    }
  }

  /**
   * Opus F3 / B3 / B5 / M2: dedicated `install_workspace_grant` operation migrated to reviewed 93bfc46 core.
   * - Pre-registers grant ciphertext against generic `nip44_decrypt`.
   * - Requires explicit pinned trust lineage (`trust` for invite/recovery_rewrap, or held epoch for epoch_roll).
   * - Verifies G, E[], P, commit(K), and pins atomically inside custody.
   * - Persists protected state when configured; wipes on failure.
   * - Returns ONLY non-secret public metadata + custodyIsolation.
   */
  async installWorkspaceGrant(input: {
    botPubkeyHex: string;
    botSecretKey: Uint8Array;
    grantEvent: Event;
    epochEvents: Event[];
    policyEvent: Event;
    trust?: E1GrantTrust;
    pinnedPolicyEventId?: string;
    boundWorkspaceId?: string | null;
  }) {
    try {
      const outer = verifyKeyGrantOuterEvent(input.grantEvent);
      this.registerGrantCiphertext(outer.nip44_ciphertext);
      if (input.boundWorkspaceId && outer.workspace_uuid !== input.boundWorkspaceId) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, "Grant workspace does not match bound session workspace", 409);
      }
      if (outer.recipient_pubkey !== input.botPubkeyHex) {
        throw new E1Error(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, "Grant recipient does not match bot identity", 409);
      }

      const ring = this.#getKeyring(input.botPubkeyHex);
      const result = await ring.installKeyGrant({
        grantEvent: input.grantEvent,
        recipientSecretKey: input.botSecretKey,
        expectedRecipientPubkey: input.botPubkeyHex,
        epochEvents: input.epochEvents,
        policyEvent: input.policyEvent,
        trust: input.trust,
        pinnedPolicyEventId: input.pinnedPolicyEventId,
      });

      await this.#persist(input.botPubkeyHex, result.workspace_uuid);
      const status = ring.getWorkspaceStatus(result.workspace_uuid);
      return {
        ...result,
        active_epoch: status.active_epoch,
        policy_generation: status.policy_generation,
        custodyIsolation: this.custodyIsolation,
      };
    } catch (error) {
      throw this.#redactError(error);
    }
  }

  /**
   * Verifies and applies a signed policy update `P` (e.g. compromise fence or same-epoch/rolled update)
   * against pinned epoch & policy heads and persists protected state.
   */
  async applyPolicyUpdate(input: {
    botPubkeyHex: string;
    workspaceUuid: string;
    policyEvent: Event;
    epochEvent?: Event;
    intermediateEpochs?: readonly E1EpochChainLink[];
    boundWorkspaceId?: string | null;
  }) {
    try {
      if (input.boundWorkspaceId && input.workspaceUuid !== input.boundWorkspaceId) {
        throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Policy update workspace does not match bound session workspace", 409);
      }
      const ring = this.#getKeyring(input.botPubkeyHex);
      const applied = await ring.verifyAndApplyPolicyUpdate({
        workspace_uuid: input.workspaceUuid,
        policyEvent: input.policyEvent,
        epochEvent: input.epochEvent,
        intermediateEpochs: input.intermediateEpochs,
      });
      await this.#persist(input.botPubkeyHex, input.workspaceUuid);
      return {
        workspace_uuid: input.workspaceUuid,
        generation: applied.generation,
        mode: applied.mode,
        active_epoch: applied.active_epoch,
        minimum_content_generation: applied.minimum_content_generation,
        compromise_fence: applied.compromise_fence,
        custodyIsolation: this.custodyIsolation,
      };
    } catch (error) {
      throw this.#redactError(error);
    }
  }

  /**
   * Encrypt content with the active epoch key and sign M (kind 9338) and optional same-author
   * `explicit_mention` I (kind 9339) strictly as the bot identity inside broker custody.
   *
   * Fails closed on unsupported pilot families, attachments, and scheduled/cross-author I.
   */
  async encryptAndSignWrite(input: {
    botPubkeyHex: string;
    botSecretKey: Uint8Array;
    workspace_uuid: string;
    app_namespace: string;
    family: string;
    record_uuid?: string;
    revision_write_uuid?: string;
    operation_uuid?: string;
    purpose: E1ContentHeader["purpose"];
    channel_uuid: string;
    thread_uuid: string;
    scope_uuid: string;
    parent_family: string;
    parent_record_uuid: string;
    thread_mode: E1ContentHeader["thread_mode"];
    operation: E1WriteOperation;
    previous_revision_id?: string;
    base_row_version?: string;
    attachment_refs?: E1AttachmentRef[];
    notify_pubkeys?: string[];
    plaintextBase64?: string;
    plaintextUtf8?: string;
    instruction?: {
      recipients: E1InstructionRecipient[];
      instruction_uuid?: string;
      operation_uuid?: string;
      ttlSeconds?: number;
      parent_instruction_uuid?: string;
      trigger_revision?: string;
    };
    boundWorkspaceId?: string | null;
    nowSeconds?: number;
  }): Promise<{
    header: E1ContentHeader;
    container_b64url: string;
    container_utf8: string | null;
    content_digest: string;
    m_event: Event;
    i_event: Event | null;
  }> {
    try {
      if (input.boundWorkspaceId && input.workspace_uuid !== input.boundWorkspaceId) {
        throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Write workspace does not match bound session workspace", 409);
      }
      assertE1PilotFamily(input.family);
      const expectedPurpose = purposeForPilotFamily(input.family);
      if (input.purpose !== expectedPurpose) {
        throw new E1Error(
          E1_ERROR_CODES.INVALID_E1_ENVELOPE,
          `Encrypted ${input.family} requires purpose=${expectedPurpose}`,
          422,
        );
      }
      if (input.attachment_refs && input.attachment_refs.length > 0) {
        throw new E1Error(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, "Encrypted attachments are blocked in this local pilot (ENC-08)", 409);
      }
      if (input.instruction) {
        if (input.instruction.trigger_revision && input.instruction.trigger_revision !== "") {
          throw new E1Error(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, "Scheduled runs are blocked in this local pilot (ENC-09)", 409);
        }
        if (input.instruction.recipients.some((r) => r[2] !== "explicit_mention")) {
          throw new E1Error(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, "Only explicit_mention agent instructions are enabled in this local pilot", 409);
        }
      }

      const ring = this.#getKeyring(input.botPubkeyHex);
      const status = ring.getWorkspaceStatus(input.workspace_uuid);
      if (status.mode === "encrypted_paused") {
        throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Workspace encryption is paused (compromise fence active)", 409);
      }

      const record_uuid = input.record_uuid ?? randomUuidV4();
      const revision_write_uuid = input.revision_write_uuid ?? randomUuidV4();
      const operation_uuid = input.operation_uuid ?? randomUuidV4();
      const createdAt = input.nowSeconds ?? Math.floor(Date.now() / 1000);

      const plaintext = input.plaintextBase64 !== undefined
        ? new Uint8Array(Buffer.from(input.plaintextBase64, "base64"))
        : new TextEncoder().encode(input.plaintextUtf8 ?? "");

      const enc = await ring.encryptWithActiveEpoch({
        workspace_uuid: input.workspace_uuid,
        app_namespace: input.app_namespace,
        family: input.family,
        record_uuid,
        revision_write_uuid,
        purpose: input.purpose,
        channel_uuid: input.channel_uuid,
        thread_uuid: input.thread_uuid,
        scope_uuid: input.scope_uuid,
        parent_family: input.parent_family,
        parent_record_uuid: input.parent_record_uuid,
        thread_mode: input.thread_mode,
        plaintext,
      });

      const manifest: E1WriteManifest = {
        header: enc.header,
        content_digest: enc.contentDigest,
        author_pubkey: input.botPubkeyHex,
        previous_revision_id: input.previous_revision_id ?? "",
        base_row_version: input.base_row_version ?? "",
        operation: input.operation,
        operation_uuid,
        attachment_refs: canonicalizeAttachmentRefs([]),
        notify_pubkeys: canonicalizeNotifyPubkeys(input.notify_pubkeys ?? []),
      };
      const mEvent = signE1Event("nstack-write-v1", buildWriteManifestJ(manifest), input.botSecretKey, createdAt);

      let iEvent: Event | null = null;
      if (input.instruction && input.instruction.recipients.length > 0) {
        const ttl = input.instruction.ttlSeconds ?? 3600;
        const inst: E1InstructionManifest = {
          workspace_uuid: enc.header.workspace_uuid,
          app_namespace: enc.header.app_namespace,
          family: enc.header.family,
          record_uuid: enc.header.record_uuid,
          revision_write_uuid: enc.header.revision_write_uuid,
          channel_uuid: enc.header.channel_uuid,
          thread_uuid: enc.header.thread_uuid,
          scope_uuid: enc.header.scope_uuid,
          parent_family: enc.header.parent_family,
          parent_record_uuid: enc.header.parent_record_uuid,
          thread_mode: enc.header.thread_mode,
          author_pubkey: input.botPubkeyHex,
          recipients: canonicalizeInstructionRecipients(input.instruction.recipients),
          instruction_uuid: input.instruction.instruction_uuid ?? randomUuidV4(),
          operation_uuid: input.instruction.operation_uuid ?? randomUuidV4(),
          policy_generation: enc.header.policy_generation,
          epoch: enc.header.epoch,
          key_id: enc.header.key_id,
          content_digest: enc.contentDigest,
          m_event_id: mEvent.id,
          created_seconds: String(createdAt),
          expires_seconds: String(createdAt + ttl),
          parent_instruction_uuid: input.instruction.parent_instruction_uuid ?? "",
          trigger_revision: "",
        };
        iEvent = signE1Event("nstack-instruction-v2", buildInstructionManifestJ(inst), input.botSecretKey, createdAt);
      }

      const isInline = input.purpose === "record";
      return {
        header: enc.header,
        container_b64url: encodeBase64Url(enc.containerBytes),
        container_utf8: isInline ? new TextDecoder().decode(enc.containerBytes) : null,
        content_digest: enc.contentDigest,
        m_event: mEvent,
        i_event: iEvent,
      };
    } catch (error) {
      throw this.#redactError(error);
    }
  }

  /**
   * Fail-closed authorized content decrypt inside broker custody (Opus B5 + manager gate):
   * - Refuses non-pilot families and custody purposes (`recovery`, `runtime-state`, `ontology`, `file`).
   * - Requires a freshly verified signed `mEvent` whose header equals `expectedContext` and whose
   *   `workspace_uuid` matches `boundWorkspaceId`.
   * - Requires live record-read authority verification (`authorizeRecordRead`) when invoked on
   *   session-facing endpoints so arbitrary caller-supplied `expectedContext` cannot unwrap blobs.
   * - Validates decrypted plaintext against strict `e1-private-payloads-v1` (and rejects any keybag markers).
   */
  async decryptContent(input: {
    botPubkeyHex: string;
    sessionId?: string;
    container_b64url?: string;
    container_utf8?: string;
    expectedContext: E1ExpectedContentContext;
    mEvent: Event;
    boundWorkspaceId?: string | null;
    requireRecordAuthority?: boolean;
    requireStructuredPayload?: boolean;
  }): Promise<{
    header: E1ContentHeader;
    plaintext_base64: string;
    plaintext_utf8: string;
    content_digest: string;
  }> {
    try {
      if (!input.mEvent) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Signed write manifest mEvent is mandatory for decryptContent", 422);
      }
      if (!input.expectedContext) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "expectedContext is mandatory for decryptContent", 422);
      }
      assertE1PilotFamily(input.expectedContext.family);
      const expectedPurpose = purposeForPilotFamily(input.expectedContext.family);
      if (input.expectedContext.purpose !== expectedPurpose) {
        throw new E1Error(
          E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
          `Custody decrypt rejects purpose=${input.expectedContext.purpose} for family=${input.expectedContext.family}`,
          409,
        );
      }
      if (input.boundWorkspaceId && input.expectedContext.workspace_uuid !== input.boundWorkspaceId) {
        throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Decrypt workspace does not match bound session workspace", 409);
      }

      const manifest = verifyWriteManifestEvent(input.mEvent);
      if (manifest.header.workspace_uuid !== input.expectedContext.workspace_uuid
        || manifest.header.family !== input.expectedContext.family
        || manifest.header.purpose !== input.expectedContext.purpose
        || manifest.header.record_uuid !== input.expectedContext.record_uuid
        || manifest.header.revision_write_uuid !== input.expectedContext.revision_write_uuid
        || manifest.header.channel_uuid !== input.expectedContext.channel_uuid
        || manifest.header.thread_uuid !== input.expectedContext.thread_uuid
        || manifest.header.scope_uuid !== input.expectedContext.scope_uuid
        || manifest.header.parent_family !== input.expectedContext.parent_family
        || manifest.header.parent_record_uuid !== input.expectedContext.parent_record_uuid
        || manifest.header.thread_mode !== input.expectedContext.thread_mode) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Signed mEvent header does not match expectedContext", 422);
      }

      if (input.requireRecordAuthority !== false) {
        if (!this.#authorizeRecordRead) {
          throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Record read authority verifier is required for session decrypt", 403);
        }
        const authorized = await this.#authorizeRecordRead({
          botPubkeyHex: input.botPubkeyHex,
          sessionId: input.sessionId,
          workspaceUuid: manifest.header.workspace_uuid,
          family: manifest.header.family,
          recordUuid: manifest.header.record_uuid,
          revisionWriteUuid: manifest.header.revision_write_uuid,
          channelUuid: manifest.header.channel_uuid,
          threadUuid: manifest.header.thread_uuid,
          mEvent: input.mEvent,
        });
        if (!authorized) {
          throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Caller is not authorized to read this encrypted record revision", 403);
        }
      }

      const containerBytes = input.container_b64url !== undefined
        ? decodeBase64Url(input.container_b64url, { fieldName: "container_b64url" })
        : new TextEncoder().encode(input.container_utf8 ?? "");
      const { header } = parseE1Container(containerBytes, expectedPurpose);
      const ring = this.#getKeyring(input.botPubkeyHex);
      const dec = await ring.decryptForWorkspace({
        workspace_uuid: manifest.header.workspace_uuid,
        epoch: header.epoch,
        containerBytes,
        expectedContext: input.expectedContext,
        expectedContentDigest: manifest.content_digest,
      });

      const plaintextUtf8 = new TextDecoder("utf-8", { fatal: true }).decode(dec.plaintext);
      if (reservedNip44PlaintextError(plaintextUtf8)) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Decrypted content carries reserved key-custody markers", 422);
      }
      if (input.requireStructuredPayload !== false) {
        decodePilotPayload(manifest.header.family, dec.plaintext);
      }

      return {
        header: dec.header,
        plaintext_base64: Buffer.from(dec.plaintext).toString("base64"),
        plaintext_utf8: plaintextUtf8,
        content_digest: dec.contentDigest,
      };
    } catch (error) {
      throw this.#redactError(error);
    }
  }

  /**
   * Receiver execution inside custody (§4.4.1) via the shared keyring seam
   * `E1WorkspaceKeyring.verifyInstructionForExecution`, which resolves the held key internally and
   * runs the single shared SDK verifier with custody fences. AP adds only its first-pilot gates:
   * pilot families and `explicit_mention` addressing for this bot.
   */
  async verifyInstructionForExecutionInCustody(input: {
    botPubkeyHex: string;
    instructionEvent: Event;
    writeEvent: Event;
    containerBytes: Uint8Array;
    nowSeconds: number;
    currentPolicyGeneration?: string;
    runtimeId: string;
    verifyAddressing: (ctx: E1AddressingContext) => boolean | Promise<boolean>;
    checkCurrentAuthority: (ctx: E1AddressingContext) => boolean | Promise<boolean>;
    claimExecution: (req: E1ExecutionClaimRequest) => E1ExecutionClaimResult | Promise<E1ExecutionClaimResult>;
  }): Promise<E1ExecutionDecision> {
    try {
      const instruction = parseInstructionEvent(input.instructionEvent);
      assertE1PilotFamily(instruction.family);
      const recipient = instruction.recipients.find((r) => r[0] === "agent" && r[1] === input.botPubkeyHex);
      if (recipient && recipient[2] !== "explicit_mention") {
        throw new E1Error(
          E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
          `Instruction address_kind=${recipient[2]} is blocked in this local pilot (explicit_mention only)`,
          409,
        );
      }
      return await this.#getKeyring(input.botPubkeyHex).verifyInstructionForExecution({
        instructionEvent: input.instructionEvent,
        writeEvent: input.writeEvent,
        containerBytes: input.containerBytes,
        selfPubkey: input.botPubkeyHex,
        nowSeconds: input.nowSeconds,
        currentPolicyGeneration: input.currentPolicyGeneration,
        runtimeId: input.runtimeId,
        verifyAddressing: input.verifyAddressing,
        checkCurrentAuthority: input.checkCurrentAuthority,
        claimExecution: input.claimExecution,
      });
    } catch (error) {
      throw this.#redactError(error);
    }
  }

  #redactError(error: unknown, extraSecrets: readonly string[] = []): Error {
    if (error instanceof E1Error) {
      return new E1Error(error.code, redactEncryptedErrorText(error.message, extraSecrets), error.httpStatus);
    }
    const msg = error instanceof Error ? error.message : "workspace_e1_custody_error";
    return new Error(redactEncryptedErrorText(msg, extraSecrets));
  }
}
