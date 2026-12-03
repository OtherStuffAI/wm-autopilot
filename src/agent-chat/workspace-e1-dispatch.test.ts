import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { getPublicKey, nip19, type Event } from "nostr-tools";
import {
  E1_ERROR_CODES,
  E1Error,
  buildInstructionManifestJ,
  buildWriteManifestJ,
  canonicalizeInstructionRecipients,
  computeCapabilitySetDigest,
  encodeBase64Url,
  hexToBytes,
  randomUuidV4,
  signE1Event,
} from "../crypto/workspace-e1.ts";
import { E1WorkspaceKeyring } from "../crypto/workspace-e1-keyring.ts";
import {
  buildDocumentContentV1,
  decodeDocumentPayload,
  decodeMessagePayload,
  decodeTaskPayload,
  encodeMessagePayload,
} from "../crypto/e1-private-payloads.ts";
import { WorkspaceE1BrokerCustody } from "../signing/workspace-e1-broker-ops.ts";
import { WorkspaceE1ExecutionStore } from "./workspace-e1-execution-store.ts";
import {
  WorkspaceE1Dispatcher,
  type E1EncryptedReplyReceipt,
  type E1EncryptedReplyRequest,
} from "./workspace-e1-dispatch.ts";
import { DirectChatTurnStore } from "./direct-chat-turn-store.ts";
import {
  WorkspaceE1FlightDeckTools,
  type NStackE1RawDocRow,
  type NStackE1RawMessageRow,
  type NStackE1RawTaskRow,
  type WorkspaceE1NStackAdapter,
} from "../flightdeck-pg/workspace-e1-tools.ts";
import { createWingmanMcpApiHandler } from "../mcp/wingman-api.ts";

const OWNER_SK = hexToBytes("1111111111111111111111111111111111111111111111111111111111111111");
const BOT_SK = hexToBytes("2222222222222222222222222222222222222222222222222222222222222222");
const OTHER_SK = hexToBytes("4444444444444444444444444444444444444444444444444444444444444444");
const OWNER_PK = getPublicKey(OWNER_SK);
const BOT_PK = getPublicKey(BOT_SK);
const OTHER_PK = getPublicKey(OTHER_SK);
const OWNER_NPUB = nip19.npubEncode(OWNER_PK);
const BOT_NPUB = nip19.npubEncode(BOT_PK);

const WS_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHAN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SCOPE_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = 1_800_000_000;

async function bootstrapOwnerAndBotCustody() {
  const ownerRing = new E1WorkspaceKeyring();
  const capDigest = await computeCapabilitySetDigest([
    ["autopilot-local", "document", "1", "2", "16777216", "enabled"],
    ["autopilot-local", "message", "1", "2", "262144", "enabled"],
    ["autopilot-local", "task", "1", "2", "262144", "enabled"],
  ]);
  const init = await ownerRing.initializeEncryptedWorkspace({
    workspace_uuid: WS_ID,
    issuerSecretKey: OWNER_SK,
    capability_set_digest: capDigest,
    createdAt: NOW,
  });
  const inv = ownerRing.createInviteAnchor({
    workspace_uuid: WS_ID,
    inviterSecretKey: OWNER_SK,
    anchor_mode: "known_recipient",
    binding_mode: "oob_secret_hmac",
    recipient_pubkey: BOT_PK,
    createdAt: NOW,
  });
  const custody = new WorkspaceE1BrokerCustody({ processIsolated: false });
  const rp = await custody.signRecipientProof({
    botPubkeyHex: BOT_PK,
    botSecretKey: BOT_SK,
    anchorEvent: inv.anchorEvent,
    inviteSecretHex: Buffer.from(inv.inviteSecret!).toString("hex"),
    nowSeconds: NOW,
  });
  const granted = await ownerRing.issueInviteKeyGrants({
    workspace_uuid: WS_ID,
    inviterSecretKey: OWNER_SK,
    anchorEvent: inv.anchorEvent,
    recipientProofEvent: rp.event,
    inviteSecret: inv.inviteSecret!,
  });
  await custody.installWorkspaceGrant({
    botPubkeyHex: BOT_PK,
    botSecretKey: BOT_SK,
    grantEvent: granted.grantEvents[0]!,
    epochEvents: [init.epochEvent],
    policyEvent: init.policyEvent,
    trust: {
      kind: "invite",
      pin: {
        inviter_pubkey: OWNER_PK,
        anchor_event_id: inv.anchorEvent.id,
        key_commitment: JSON.parse(init.epochEvent.content)[5],
      },
      anchorEvent: inv.anchorEvent,
      recipientProofEvent: rp.event,
    },
  });
  return { ownerRing, init, custody };
}

async function createEncryptedMentionMessage(opts: {
  ownerRing: E1WorkspaceKeyring;
  authorSecretKey?: Uint8Array;
  instructionSignerSecretKey?: Uint8Array;
  body?: string;
  mentions?: Array<{ type: "agent" | "person"; npub: string; label: string }>;
  metadata?: Record<string, unknown>;
  threadTitle?: string;
  createdSeconds?: number;
  ttlSeconds?: number;
  triggerRevision?: string;
  addressKind?: "explicit_mention" | "inherited_thread";
  authorityRef?: string;
}) {
  const authorSk = opts.authorSecretKey ?? OWNER_SK;
  const authorPk = getPublicKey(authorSk);
  const instSk = opts.instructionSignerSecretKey ?? authorSk;
  const instPk = getPublicKey(instSk);
  const recordUuid = randomUuidV4();
  const threadUuid = randomUuidV4();
  const revisionWriteUuid = randomUuidV4();
  const created = opts.createdSeconds ?? NOW;
  const expires = created + (opts.ttlSeconds ?? 3600);
  const plaintextBytes = encodeMessagePayload({
    body: opts.body ?? `Secret prompt for @[PilotBot](mention:agent:${BOT_NPUB}): summarize alpha-99`,
    mentions: opts.mentions ?? [{ type: "agent", npub: BOT_NPUB, label: "PilotBot" }],
    thread_title: opts.threadTitle ?? "Private Ops",
    metadata: opts.metadata ?? {},
  });
  const enc = await opts.ownerRing.encryptWithActiveEpoch({
    workspace_uuid: WS_ID,
    app_namespace: "flightdeck",
    family: "message",
    record_uuid: recordUuid,
    revision_write_uuid: revisionWriteUuid,
    purpose: "record",
    channel_uuid: CHAN_ID,
    thread_uuid: threadUuid,
    scope_uuid: SCOPE_ID,
    parent_family: "",
    parent_record_uuid: "",
    thread_mode: "root",
    plaintext: plaintextBytes,
  });
  const mEvent = signE1Event("nstack-write-v1", buildWriteManifestJ({
    header: enc.header,
    content_digest: enc.contentDigest,
    author_pubkey: authorPk,
    previous_revision_id: "",
    base_row_version: "",
    operation: "create",
    operation_uuid: randomUuidV4(),
    attachment_refs: [],
    notify_pubkeys: [],
  }), authorSk, created);

  const addrKind = opts.addressKind ?? "explicit_mention";
  const iEvent = signE1Event("nstack-instruction-v2", buildInstructionManifestJ({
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
    author_pubkey: instPk,
    recipients: canonicalizeInstructionRecipients([["agent", BOT_PK, addrKind, opts.authorityRef ?? ""]]),
    instruction_uuid: randomUuidV4(),
    operation_uuid: randomUuidV4(),
    policy_generation: enc.header.policy_generation,
    epoch: enc.header.epoch,
    key_id: enc.header.key_id,
    content_digest: enc.contentDigest,
    m_event_id: mEvent.id,
    created_seconds: String(created),
    expires_seconds: String(expires),
    parent_instruction_uuid: "",
    trigger_revision: opts.triggerRevision ?? "",
  }), instSk, created);

  return {
    enc,
    mEvent,
    iEvent,
    ref: {
      workspace_uuid: WS_ID,
      family: "message",
      record_uuid: recordUuid,
      revision_write_uuid: revisionWriteUuid,
      channel_uuid: CHAN_ID,
      thread_uuid: threadUuid,
      content_digest: enc.contentDigest,
      m_event: mEvent,
      i_event: iEvent,
      container_b64url: encodeBase64Url(enc.containerBytes),
      expires_seconds: expires,
    },
  };
}

describe("ENC-04/09 local encrypted dispatch, revocation, recovery, receipts, and HTTP tool boundary", () => {
  test("end-to-end ciphertext hydration -> active-memory inference -> encrypted bot reply, with zero plaintext/key in SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e1-dispatch-e2e-"));
    try {
      const dbPath = join(dir, "e1-exec.sqlite");
      const { ownerRing, custody } = await bootstrapOwnerAndBotCustody();
      const store = new WorkspaceE1ExecutionStore(dbPath);
      const msg = await createEncryptedMentionMessage({ ownerRing });
      const sentReplies: E1EncryptedReplyRequest[] = [];
      let modelCalls = 0;

      const dispatcher = new WorkspaceE1Dispatcher({
        custody,
        store,
        nowSeconds: () => NOW + 10,
        withBotSecretKey: async (_pk, fn) => await fn(BOT_SK),
        transport: {
          hydrateRevision: async () => ({
            workspace_uuid: WS_ID,
            family: "message",
            record_uuid: msg.ref.record_uuid,
            revision_write_uuid: msg.ref.revision_write_uuid,
            channel_uuid: CHAN_ID,
            thread_uuid: msg.ref.thread_uuid,
            scope_uuid: SCOPE_ID,
            m_event: msg.mEvent,
            i_event: msg.iEvent,
            container_bytes: msg.enc.containerBytes,
          }),
          checkCurrentAuthority: async () => true,
          publishEncryptedReply: async (req) => {
            sentReplies.push(req);
            return { record_id: req.record_uuid, revision_write_uuid: req.revision_write_uuid, operation_uuid: req.operation_uuid };
          },
        },
        modelRunner: {
          runInference: async ({ decoded }) => {
            modelCalls += 1;
            expect(decoded.family).toBe("message");
            if (decoded.family === "message") {
              expect(decoded.payload.body).toContain("summarize alpha-99");
            }
            return { replyBody: "Confidential summary of alpha-99 ready." };
          },
        },
      });

      const outcome = await dispatcher.dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: msg.ref });
      expect(outcome.status).toBe("completed");
      if (outcome.status === "completed") {
        expect(outcome.disposition).toBe("claimed");
        expect(outcome.modelInvoked).toBe(true);
      }
      expect(modelCalls).toBe(1);
      expect(sentReplies.length).toBe(1);

      // Owner decrypts the bot's reply to prove real E2E interoperability (and bot signed as bot, never owner!)
      const replyReq = sentReplies[0]!;
      expect(replyReq.e1.m_event.pubkey).toBe(BOT_PK);
      expect(replyReq.e1.m_event.kind).toBe(9338);
      const replyBytes = Buffer.from(replyReq.e1.container_b64url, "base64url");
      const ownerDec = await ownerRing.decryptForWorkspace({
        workspace_uuid: WS_ID,
        epoch: "1",
        containerBytes: new Uint8Array(replyBytes),
        expectedContentDigest: JSON.parse(replyReq.e1.m_event.content)[3],
        expectedContext: {
          workspace_uuid: WS_ID,
          app_namespace: "flightdeck",
          family: "message",
          record_uuid: replyReq.record_uuid,
          revision_write_uuid: replyReq.revision_write_uuid,
          purpose: "record",
          channel_uuid: CHAN_ID,
          thread_uuid: replyReq.thread_uuid,
          scope_uuid: SCOPE_ID,
          parent_family: "",
          parent_record_uuid: "",
          thread_mode: "reply",
        },
      });
      const decodedReply = decodeMessagePayload(ownerDec.plaintext);
      expect(decodedReply.body).toBe("Confidential summary of alpha-99 ready.");

      // Completed redelivery within TTL: ZERO model invocation, ZERO duplicate reply!
      const redelivery = await dispatcher.dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: msg.ref });
      expect(redelivery.status).toBe("completed");
      if (redelivery.status === "completed") {
        expect(redelivery.disposition).toBe("completed");
        expect(redelivery.modelInvoked).toBe(false);
      }
      expect(modelCalls).toBe(1);
      expect(sentReplies.length).toBe(1);

      // Inspect raw SQLite file on disk: ZERO decrypted prompt, ZERO decrypted reply, ZERO raw keys!
      store.close();
      const rawDbText = readFileSync(dbPath).toString("latin1");
      expect(rawDbText).not.toContain("summarize alpha-99");
      expect(rawDbText).not.toContain("Confidential summary of alpha-99");
      expect(rawDbText).not.toContain(Buffer.from(BOT_SK).toString("hex"));
      expect(rawDbText).not.toContain(Buffer.from(OWNER_SK).toString("hex"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects missing/locked key, metadata-smuggled mention, pre-inference revocation, post-inference revocation, stale epoch/fence, expired before claim, and scheduled/cross-author laundering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e1-dispatch-neg-"));
    try {
      const store = new WorkspaceE1ExecutionStore(join(dir, "neg.sqlite"));
      const { ownerRing, custody } = await bootstrapOwnerAndBotCustody();
      const msg = await createEncryptedMentionMessage({ ownerRing });
      let modelCalls = 0;
      let sentCount = 0;
      let preInferenceOk = true;
      let preEffectOk = true;
      let clock = NOW + 5;

      const makeDispatcher = (customCustody = custody) => new WorkspaceE1Dispatcher({
        custody: customCustody,
        store,
        nowSeconds: () => clock,
        withBotSecretKey: async (_pk, fn) => await fn(BOT_SK),
        transport: {
          hydrateRevision: async (ref) => ({
            workspace_uuid: ref.workspace_uuid,
            family: ref.family,
            record_uuid: ref.record_uuid,
            revision_write_uuid: ref.revision_write_uuid,
            channel_uuid: ref.channel_uuid,
            thread_uuid: ref.thread_uuid,
            scope_uuid: SCOPE_ID,
            m_event: ref.m_event,
            i_event: ref.i_event,
            container_bytes: new Uint8Array(Buffer.from(ref.container_b64url!, "base64url")),
          }),
          checkCurrentAuthority: async (ctx) => ctx.phase === "pre_inference" ? preInferenceOk : preEffectOk,
          publishEncryptedReply: async (req) => {
            sentCount += 1;
            return { record_id: req.record_uuid, revision_write_uuid: req.revision_write_uuid, operation_uuid: req.operation_uuid };
          },
        },
        modelRunner: {
          runInference: async () => {
            modelCalls += 1;
            return { replyBody: "reply" };
          },
        },
      });

      // 1. Missing/locked key -> 409 missing_epoch_key, zero model invocation
      const emptyCustody = new WorkspaceE1BrokerCustody({ processIsolated: false });
      await expect(makeDispatcher(emptyCustody).dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: msg.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.MISSING_EPOCH_KEY, httpStatus: 409 });
      expect(modelCalls).toBe(0);

      // 2. Metadata-smuggled mention (tag ONLY in metadata, not body) -> 422 invalid_e1_envelope, zero claim
      const smuggled = await createEncryptedMentionMessage({
        ownerRing,
        body: "Totally normal message with no mention",
        metadata: { sneak: `@[PilotBot](mention:agent:${BOT_NPUB})` },
      });
      await expect(makeDispatcher().dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: smuggled.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.INVALID_E1_ENVELOPE, httpStatus: 422 });
      expect(store.getClaim(WS_ID, JSON.parse(smuggled.iEvent.content)[15])).toBeNull();

      // 3. Stale/expired before claim -> 409 instruction_stale, NO claim recorded!
      const expiringMsg = await createEncryptedMentionMessage({ ownerRing, createdSeconds: NOW - 4000, ttlSeconds: 600 });
      await expect(makeDispatcher().dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: expiringMsg.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.INSTRUCTION_STALE, httpStatus: 409 });
      expect(store.getClaim(WS_ID, JSON.parse(expiringMsg.iEvent.content)[15])).toBeNull();

      // 4. Scheduled run (`I[25]` trigger_revision non-empty) & cross-author laundering & non-explicit_mention -> 409 unsupported_crypto_capability
      const schedMsg = await createEncryptedMentionMessage({ ownerRing, triggerRevision: randomUuidV4() });
      await expect(makeDispatcher().dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: schedMsg.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, httpStatus: 409 });

      const crossAuthorMsg = await createEncryptedMentionMessage({ ownerRing, instructionSignerSecretKey: OTHER_SK });
      await expect(makeDispatcher().dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: crossAuthorMsg.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, httpStatus: 409 });

      const nonMentionMsg = await createEncryptedMentionMessage({
        ownerRing,
        addressKind: "inherited_thread",
        authorityRef: randomUuidV4(),
      });
      await expect(makeDispatcher().dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: nonMentionMsg.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, httpStatus: 409 });

      // 5. Revoked queued agent PRE-INFERENCE -> 409 authority_changed, zero model call, zero reply
      preInferenceOk = false;
      const preRevokedMsg = await createEncryptedMentionMessage({ ownerRing });
      await expect(makeDispatcher().dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: preRevokedMsg.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.AUTHORITY_CHANGED, httpStatus: 409 });
      expect(modelCalls).toBe(0);
      expect(sentCount).toBe(0);
      preInferenceOk = true;

      // 6. Revoked queued agent POST-INFERENCE / PRE-EFFECT -> model ran once, ZERO reply sent!
      preEffectOk = false;
      const postRevokedMsg = await createEncryptedMentionMessage({ ownerRing });
      await expect(makeDispatcher().dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: postRevokedMsg.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.AUTHORITY_CHANGED, httpStatus: 409 });
      expect(modelCalls).toBe(1);
      expect(sentCount).toBe(0);
      preEffectOk = true;

      // 7. Compromise fence (`encrypted_paused`) blocks execution even with valid key
      const capDigest = await computeCapabilitySetDigest([
        ["autopilot-local", "message", "1", "2", "262144", "enabled"],
      ]);
      const fence = await ownerRing.fenceCompromise({
        workspace_uuid: WS_ID,
        issuerSecretKey: OWNER_SK,
      });
      await custody.applyPolicyUpdate({
        botPubkeyHex: BOT_PK,
        workspaceUuid: WS_ID,
        policyEvent: fence.policyEvent,
      });
      const fencedMsg = await createEncryptedMentionMessage({ ownerRing });
      await expect(makeDispatcher().dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: fencedMsg.ref }))
        .rejects.toMatchObject({ code: E1_ERROR_CODES.AUTHORITY_CHANGED, httpStatus: 409 });

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("restart after claim resumes lease cleanly, fences stale worker, and lost-ack reconciles by receipt with ZERO duplicate reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e1-dispatch-restart-"));
    try {
      const dbPath = join(dir, "restart.sqlite");
      const { ownerRing, custody } = await bootstrapOwnerAndBotCustody();
      const msg = await createEncryptedMentionMessage({ ownerRing });
      const instUuid = JSON.parse(msg.iEvent.content)[15] as string;

      // Server ledger simulating NStack accepting write on attempt 1, then dropping TCP response (lost ack!)
      const serverReceipts = new Map<string, E1EncryptedReplyReceipt>();
      let serverAcceptedWrites = 0;
      let dropFirstAck = true;
      let modelCalls = 0;

      const buildDispatcher = (store: WorkspaceE1ExecutionStore) => new WorkspaceE1Dispatcher({
        custody,
        store,
        nowSeconds: () => NOW + 20,
        withBotSecretKey: async (_pk, fn) => await fn(BOT_SK),
        transport: {
          hydrateRevision: async () => ({
            workspace_uuid: WS_ID,
            family: "message",
            record_uuid: msg.ref.record_uuid,
            revision_write_uuid: msg.ref.revision_write_uuid,
            channel_uuid: CHAN_ID,
            thread_uuid: msg.ref.thread_uuid,
            scope_uuid: SCOPE_ID,
            m_event: msg.mEvent,
            i_event: msg.iEvent,
            container_bytes: msg.enc.containerBytes,
          }),
          checkCurrentAuthority: async () => true,
          lookupWriteReceipt: async ({ operation_uuid }) => serverReceipts.get(operation_uuid) ?? null,
          publishEncryptedReply: async (req) => {
            const existing = serverReceipts.get(req.operation_uuid);
            if (existing) return { ...existing, replayed: true };
            serverAcceptedWrites += 1;
            const receipt: E1EncryptedReplyReceipt = {
              record_id: req.record_uuid,
              revision_write_uuid: req.revision_write_uuid,
              operation_uuid: req.operation_uuid,
            };
            serverReceipts.set(req.operation_uuid, receipt);
            if (dropFirstAck) {
              dropFirstAck = false;
              throw new Error("Simulated network drop after server commit (lost ack)");
            }
            return receipt;
          },
        },
        modelRunner: {
          runInference: async () => {
            modelCalls += 1;
            return { replyBody: "Exactly-once reply" };
          },
        },
      });

      // Attempt 1: commits on server, loses ack before completing claim -> throws network error
      const store1 = new WorkspaceE1ExecutionStore(dbPath);
      const runtimeId1 = store1.getOrCreateRuntimeId();
      await expect(buildDispatcher(store1).dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: msg.ref })).rejects.toThrow("lost ack");
      expect(serverAcceptedWrites).toBe(1);
      expect(modelCalls).toBe(1);
      const claimAfterCrash = store1.getClaim(WS_ID, instUuid)!;
      expect(claimAfterCrash.state).toBe("claimed");
      expect(claimAfterCrash.lease_generation).toBe(1);
      store1.close();

      // Simulate full Autopilot restart: reopen SQLite DB, same persistent runtime_id!
      const store2 = new WorkspaceE1ExecutionStore(dbPath);
      expect(store2.getOrCreateRuntimeId()).toBe(runtimeId1);

      const resumed = await buildDispatcher(store2).dispatchOpaqueRef({ botPubkeyHex: BOT_PK, ref: msg.ref });
      expect(resumed.status).toBe("completed");
      if (resumed.status === "completed") {
        expect(resumed.disposition).toBe("resume");
        expect(resumed.modelInvoked).toBe(false);
        expect(resumed.reconciledFromReceipt).toBe(true);
      }
      // ZERO duplicate reply on server, ZERO duplicate model invocation!
      expect(serverAcceptedWrites).toBe(1);
      expect(modelCalls).toBe(1);

      // Post-TTL read-only result lookup works even after instruction expires
      const postTtlResult = store2.getCompletedResult(WS_ID, instUuid);
      expect(postTtlResult?.result_ref).toBeTruthy();

      // Stale worker holding old lease_generation=1 is fenced
      expect(() => store2.assertLeaseCurrent(WS_ID, instUuid, 1)).toThrow(E1Error);

      // Non-receipted external effect marks `uncertain` and NEVER auto-retries on resume!
      const msg2 = await createEncryptedMentionMessage({ ownerRing });
      const inst2 = JSON.parse(msg2.iEvent.content)[15] as string;
      const claim2 = store2.claimExecution({
        workspace_uuid: WS_ID,
        instruction_uuid: inst2,
        operation_uuid: randomUuidV4(),
        instruction_event_id: msg2.iEvent.id,
        runtime_id: runtimeId1,
        now_seconds: NOW,
        expires_seconds: NOW + 3600,
      });
      expect(claim2.disposition).toBe("claimed");
      const disp2 = buildDispatcher(store2);
      let extCalls = 0;
      const ext1 = await disp2.executeExternalEffect({
        workspace_uuid: WS_ID,
        instruction_uuid: inst2,
        step_id: "send_email",
        params_digest: "a".repeat(64),
        held_lease_generation: 1,
        supports_receipt: false,
        execute: async () => {
          extCalls += 1;
          throw new Error("SMTP timeout");
        },
      });
      expect(ext1.status).toBe("uncertain");
      const ext2 = await disp2.executeExternalEffect({
        workspace_uuid: WS_ID,
        instruction_uuid: inst2,
        step_id: "send_email",
        params_digest: "a".repeat(64),
        held_lease_generation: 1,
        supports_receipt: false,
        execute: async () => {
          extCalls += 1;
          return { receiptRef: "never", result: null };
        },
      });
      expect(ext2.status).toBe("uncertain");
      expect(extCalls).toBe(1); // NEVER auto-retried!

      // Plaintext DirectChatTurnStore refuses saving plaintext prompt/reply for encrypted_direct_chat
      const turnStore = new DirectChatTurnStore(join(dir, "turns.sqlite"));
      expect(() => turnStore.save({
        turnId: "t1",
        routingKey: "rk",
        sourceMessageIds: ["m1"],
        clientRequestId: "cr1",
        replyBody: "secret plaintext",
        publishedMessageId: null,
        state: "reply_ready",
        promptType: "encrypted_direct_chat",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })).toThrow("WorkspaceE1ExecutionStore");
      turnStore.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("actual HTTP tool boundary (/api/mcp/wingman/*): encrypted message/task/doc round-trip, unsupported 409, unsafe tool 403, and standard plaintext compatibility", async () => {
    const { ownerRing, custody } = await bootstrapOwnerAndBotCustody();
    const storedMessages: NStackE1RawMessageRow[] = [];
    const storedTasks = new Map<string, NStackE1RawTaskRow>();
    const storedDocs = new Map<string, NStackE1RawDocRow>();
    const storedBlobs = new Map<string, Uint8Array>();

    const adapter: WorkspaceE1NStackAdapter = {
      getWorkspaceEncryptionState: async () => ({
        mode: "encrypted_active",
        generation: 1,
        active_epoch: 1,
        key_id: ownerRing.getWorkspaceStatus(WS_ID).active_key_id,
        membership_revision: 1,
      }),
      listEncryptedMessages: async () => ({ messages: storedMessages, complete: true }),
      postEncryptedMessage: async ({ workspaceId, channelId, body }) => {
        const e1 = body.e1 as any;
        const mPayload = JSON.parse(e1.m_event.content);
        const h = mPayload[2];
        // Assert NStack received ZERO clear body/title/mentions
        expect(body.body).toBeUndefined();
        expect(body.mentions).toBeUndefined();
        const row: NStackE1RawMessageRow = {
          id: h[6],
          workspace_id: workspaceId,
          channel_id: channelId,
          thread_id: h[13] || null,
          row_version: 1,
          created_at: new Date().toISOString(),
          metadata: {
            e1: {
              v: 1, family: "message", record_uuid: h[6], revision_write_uuid: h[7],
              content_digest: mPayload[3], epoch: h[9], key_id: h[10], policy_generation: h[11],
              m_event: e1.m_event, container_b64url: e1.container_b64url,
            },
          },
        };
        storedMessages.push(row);
        return { message: row };
      },
      postEncryptedTask: async ({ workspaceId, channelId, body }) => {
        const e1 = body.e1 as any;
        const mPayload = JSON.parse(e1.m_event.content);
        const h = mPayload[2];
        expect(body.title).toBeUndefined();
        expect(body.description).toBeUndefined();
        expect(body.priority).toBeUndefined();
        const row: NStackE1RawTaskRow = {
          id: h[6], workspace_id: workspaceId, channel_id: channelId,
          state: String(body.state ?? "new"), row_version: 1,
          metadata: {
            e1: {
              v: 1, family: "task", record_uuid: h[6], revision_write_uuid: h[7],
              content_digest: mPayload[3], epoch: h[9], key_id: h[10], policy_generation: h[11],
              m_event: e1.m_event, container_b64url: e1.container_b64url,
            },
          },
        };
        storedTasks.set(row.id, row);
        return { task: row };
      },
      getEncryptedTask: async ({ taskId }) => ({ task: storedTasks.get(taskId)! }),
      patchEncryptedTask: async ({ taskId, body }) => {
        const prev = storedTasks.get(taskId)!;
        const e1 = body.e1 as any;
        const mPayload = JSON.parse(e1.m_event.content);
        const h = mPayload[2];
        const next: NStackE1RawTaskRow = {
          ...prev,
          state: String(body.state ?? prev.state),
          row_version: prev.row_version + 1,
          metadata: {
            e1: {
              v: 1, family: "task", record_uuid: h[6], revision_write_uuid: h[7],
              content_digest: mPayload[3], epoch: h[9], key_id: h[10], policy_generation: h[11],
              m_event: e1.m_event, container_b64url: e1.container_b64url,
            },
          },
        };
        storedTasks.set(taskId, next);
        return { task: next };
      },
      acquireEditLease: async () => ({ lease_token: "lease-1" }),
      uploadEncryptedDocBody: async ({ bytes }) => {
        const id = randomUuidV4();
        storedBlobs.set(id, bytes);
        return { storage_object_id: id };
      },
      downloadEncryptedDocBody: async ({ storageObjectId }) => storedBlobs.get(storageObjectId)!,
      postEncryptedDoc: async ({ workspaceId, channelId, body }) => {
        const e1 = body.e1 as any;
        const mPayload = JSON.parse(e1.m_event.content);
        const h = mPayload[2];
        expect(body.title).toBeUndefined();
        expect(body.body).toBeUndefined();
        expect(body.summary).toBeUndefined();
        const row: NStackE1RawDocRow = {
          id: h[6], workspace_id: workspaceId, channel_id: channelId, row_version: 1,
          metadata: {
            e1: {
              v: 1, family: "document", record_uuid: h[6], revision_write_uuid: h[7],
              content_digest: mPayload[3], epoch: h[9], key_id: h[10], policy_generation: h[11],
              m_event: e1.m_event, storage_object_id: e1.storage_object_id,
            },
          },
        };
        storedDocs.set(row.id, row);
        return { doc: row };
      },
      getEncryptedDoc: async ({ documentId }) => ({ doc: storedDocs.get(documentId)! }),
      patchEncryptedDoc: async ({ documentId, body }) => {
        const prev = storedDocs.get(documentId)!;
        const e1 = body.e1 as any;
        const mPayload = JSON.parse(e1.m_event.content);
        const h = mPayload[2];
        const next: NStackE1RawDocRow = {
          ...prev,
          row_version: prev.row_version + 1,
          metadata: {
            e1: {
              v: 1, family: "document", record_uuid: h[6], revision_write_uuid: h[7],
              content_digest: mPayload[3], epoch: h[9], key_id: h[10], policy_generation: h[11],
              m_event: e1.m_event, storage_object_id: e1.storage_object_id,
            },
          },
        };
        storedDocs.set(documentId, next);
        return { doc: next };
      },
    };

    const e1Tools = new WorkspaceE1FlightDeckTools({ custody, adapter, nowSeconds: () => NOW });
    const encSessionId = "sess-enc-http";
    const stdSessionId = "sess-std-http";
    const botIdentity = {
      botSecret: BOT_SK,
      botPubkeyHex: BOT_PK,
      botNpub: BOT_NPUB,
    } as any;

    const handler = createWingmanMcpApiHandler({
      getSession: (id) => {
        if (id === encSessionId) {
          return {
            id, npub: OWNER_NPUB, status: "running",
            metadata: {
              AGENT: true, billingMode: "subscription",
              encryptedWorkspace: true,
              flightdeckTowerServiceNpub: OWNER_NPUB,
              flightdeckWorkspaceId: WS_ID,
              flightdeckChannelId: CHAN_ID,
              flightdeckScopeId: SCOPE_ID,
              flightdeckAgentNpub: BOT_NPUB,
            },
          } as any;
        }
        if (id === stdSessionId) {
          return {
            id, npub: OWNER_NPUB, status: "running",
            metadata: {
              AGENT: true, billingMode: "subscription",
              flightdeckTowerServiceNpub: OWNER_NPUB,
              flightdeckWorkspaceId: "99999999-9999-4999-8999-999999999999",
              flightdeckChannelId: CHAN_ID,
              flightdeckAgentNpub: BOT_NPUB,
            },
          } as any;
        }
        return null;
      },
      resolveFlightDeckDirectContext: (binding) => ({
        subscriptionId: "sub-1",
        backendBaseUrl: "http://127.0.0.1:47911",
        appNpub: OWNER_NPUB,
        botIdentity,
      }),
      workspaceE1Custody: custody,
      workspaceE1Tools: e1Tools,
      listSessions: () => [],
      createSession: async () => ({} as any),
      enableNightWatch: () => ({}),
      stopSession: async () => null,
      scheduleArchive: () => {},
      getSessionLogs: async () => ["ordinary log"],
      getSessionMessages: async () => [],
      listApps: async () => [],
      getAppStatus: async () => ({} as any),
      runAppAction: async () => ({} as any),
      tailAppLogs: async () => [],
      caproverStore: {} as any,
      getCaproverClient: () => null,
      userSkillsRoot: "",
      defaultSkillsRoot: "",
      userSettingsStore: {} as any,
      artifactsStore: {} as any,
      openRouterApiKey: null,
      findProjectByDirectory: () => null,
      memoryStore: { search: () => [], save: () => ({}) } as any,
      getWingmanNpub: () => BOT_NPUB,
      setPinnedFile: () => null,
      removePinnedFile: () => null,
      setPinnedFiles: () => null,
    });

    const callHttp = async (path: string, method: "GET" | "POST", body?: Record<string, unknown>) => {
      const url = new URL(`http://127.0.0.1:3699${path}`);
      const req = new Request(url.toString(), {
        method,
        headers: body ? { "content-type": "application/json" } : {},
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return (await handler(req, url, method))!;
    };

    // 1. Unsafe HTTP MCP routes are DENIED (403) for encrypted session under same-UID custody!
    for (const [path, method, body] of [
      ["/api/mcp/wingman/memory", "POST", { sessionId: encSessionId, content: "secret" }],
      ["/api/mcp/wingman/logs?sessionId=" + encSessionId, "GET", undefined],
      ["/api/mcp/wingman/artifact/pin", "POST", { sessionId: encSessionId, filePath: "/etc/passwd" }],
      ["/api/mcp/wingman/project-tool", "POST", { sessionId: encSessionId, tool: "shell", args: {} }],
    ] as const) {
      const res = await callHttp(path, method, body as any);
      expect(res.status).toBe(403);
      expect((await res.json() as any).code).toBe("encrypted_tool_policy_denied");
    }

    // Standard (non-encrypted) session still works on ordinary routes!
    const stdLogs = await callHttp(`/api/mcp/wingman/logs?sessionId=${stdSessionId}&source=session&id=${stdSessionId}`, "GET");
    expect(stdLogs.status).toBe(200);
    const stdCtx = await callHttp("/api/mcp/wingman/flightdeck", "POST", { sessionId: stdSessionId, action: "context" });
    expect(stdCtx.status).toBe(200);
    expect((await stdCtx.json() as any).workspaceEncryption).toBeUndefined();

    // 2. Encrypted Flight Deck `context` reports custodyIsolation & strips messageText
    const encCtx = await callHttp("/api/mcp/wingman/flightdeck", "POST", { sessionId: encSessionId, action: "context" });
    expect(encCtx.status).toBe(200);
    const encCtxJson = await encCtx.json() as any;
    expect(encCtxJson.workspaceEncryption.encrypted).toBe(true);
    expect(encCtxJson.chat.messageText).toBeNull();

    // 3. Unsupported encrypted Flight Deck actions fail closed with 409 unsupported_crypto_capability!
    for (const action of ["file_upload", "task_comment", "doc_reply", "daily_scope_get", "context_tree_list"]) {
      const res = await callHttp("/api/mcp/wingman/flightdeck", "POST", { sessionId: encSessionId, action });
      expect(res.status).toBe(409);
      expect((await res.json() as any).code).toBe("unsupported_crypto_capability");
    }

    // 4. A native (non-executor) session bound to the encrypted workspace is refused for EVERY pilot
    //    action before any decrypt/encrypt (B1); nothing is written.
    for (const action of ["thread_read", "chat_reply", "task_create", "task_get", "task_state", "doc_create", "doc_get", "doc_update"]) {
      const res = await callHttp("/api/mcp/wingman/flightdeck", "POST", { sessionId: encSessionId, action, body: "x", title: "x" });
      expect(res.status).toBe(409);
      expect((await res.json() as any).code).toBe("unsupported_crypto_capability");
    }
    expect(storedBlobs.size).toBe(0);

    // Component level (NOT reachable by native sessions): the typed tool handler's encrypted round trips.
    const callTool = async (_path: string, _method: "POST", body: Record<string, unknown>) => {
      const { sessionId: toolSessionId, action, ...rest } = body as { sessionId: string; action: string } & Record<string, unknown>;
      return await e1Tools.handleAction(action, rest, {
        sessionId: toolSessionId, workspaceId: WS_ID, channelId: CHAN_ID, threadId: null, taskId: null, documentId: null,
        scopeId: SCOPE_ID, botPubkeyHex: BOT_PK, withBotSecretKey: async (fn) => await fn(new Uint8Array(BOT_SK)),
      });
    };
    // 4b. Encrypted chat_reply + thread_read round-trip (tool handler)
    const replyRes = await callTool("/api/mcp/wingman/flightdeck", "POST", {
      sessionId: encSessionId, action: "chat_reply", body: "Encrypted HTTP reply",
    });
    expect(replyRes.status).toBe(200);
    expect(storedMessages[0]?.thread_id).toMatch(/^[0-9a-f-]{36}$/);
    const readRes = await callTool("/api/mcp/wingman/flightdeck", "POST", {
      sessionId: encSessionId, action: "thread_read", threadId: storedMessages[0]?.thread_id,
    });
    expect(readRes.status).toBe(200);
    const readJson = await readRes.json() as any;
    expect(readJson.messages.length).toBe(1);
    expect(readJson.messages[0].body).toBe("Encrypted HTTP reply");

    // 5. Encrypted task_create -> task_get -> task_state round-trip (tool handler)
    const taskCreateRes = await callTool("/api/mcp/wingman/flightdeck", "POST", {
      sessionId: encSessionId, action: "task_create", title: "Private Task", description: "Details", priority: "rock",
    });
    expect(taskCreateRes.status).toBe(200);
    const taskId = (await taskCreateRes.json() as any).record_uuid as string;
    const taskStateRes = await callTool("/api/mcp/wingman/flightdeck", "POST", {
      sessionId: encSessionId, action: "task_state", task_id: taskId, state: "in_progress",
    });
    expect(taskStateRes.status).toBe(200);
    const taskGetRes = await callTool("/api/mcp/wingman/flightdeck", "POST", {
      sessionId: encSessionId, action: "task_get", task_id: taskId,
    });
    expect(taskGetRes.status).toBe(200);
    const taskJson = await taskGetRes.json() as any;
    expect(taskJson.task.title).toBe("Private Task");
    expect(taskJson.task.state).toBe("in_progress");

    // 6. Encrypted doc_create -> doc_get -> doc_update round-trip (tool handler) (`doc-body` NSTKE1B!)
    const docCreateRes = await callTool("/api/mcp/wingman/flightdeck", "POST", {
      sessionId: encSessionId, action: "doc_create", title: "Secret Spec", body: "# V1\n\nConfidential.",
    });
    expect(docCreateRes.status).toBe(200);
    const docId = (await docCreateRes.json() as any).record_uuid as string;
    const docUpdateRes = await callTool("/api/mcp/wingman/flightdeck", "POST", {
      sessionId: encSessionId, action: "doc_update", document_id: docId, body: "# V2\n\nUpdated confidential.",
    });
    expect(docUpdateRes.status).toBe(200);
    const docGetRes = await callTool("/api/mcp/wingman/flightdeck", "POST", {
      sessionId: encSessionId, action: "doc_get", document_id: docId,
    });
    expect(docGetRes.status).toBe(200);
    const docJson = await docGetRes.json() as any;
    expect(docJson.doc.title).toBe("Secret Spec");
    expect(docJson.body_text).toBe("# V2\n\nUpdated confidential.");
    // Verify stored doc blob is ciphertext NSTKE1B!, never plaintext!
    for (const blob of storedBlobs.values()) {
      expect(Buffer.from(blob.subarray(0, 8)).toString("ascii")).toBe("NSTKE1B!");
      expect(Buffer.from(blob).toString("latin1")).not.toContain("Updated confidential");
    }
  });
});
