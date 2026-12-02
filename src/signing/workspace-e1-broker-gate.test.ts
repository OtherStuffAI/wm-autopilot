import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { getEventHash, getPublicKey, nip19 } from "nostr-tools";
import { CapabilityBroker, buildDefaultAgentCapabilityPolicy } from "./capability-broker";
import { ApplicationSigner } from "./application-signer";
import { handleSigningApi } from "./signing-api";
import { validateSigningPolicyDraft } from "./signing-policy-validation";
import { signSecretEvent } from "../secrets/secret-events";
import { normalizeSecretPolicy } from "../secrets/secret-policy";
import { nip44Encrypt } from "../nostr/nip44-crypto";
import { evaluateEncryptedShellAccess } from "./encrypted-session-policy";
import { createFileProtectedStatePersistence, type WorkspaceE1ProtectedStatePersistence } from "./workspace-e1-protected-state";
import {
  E1_ERROR_CODES,
  bytesToHex,
  computeCapabilitySetDigest,
  hexToBytes,
  randomUuidV4,
} from "../crypto/workspace-e1.ts";
import { E1WorkspaceKeyring } from "../crypto/workspace-e1-keyring.ts";
import { E1Error } from "../crypto/workspace-e1.ts";
import { WorkspaceE1ControlPlane } from "./workspace-e1-control-plane";
import { WorkspaceE1ExpectationStore } from "../agent-chat/workspace-e1-expectation-store";
import { encodeMessagePayload } from "../crypto/e1-private-payloads.ts";
import { handleNostrSignEvent } from "../mcp/tools/nostr-sign-event";
import { handleNostrPublishEvent } from "../mcp/tools/nostr-publish-event";

const OWNER_SK = hexToBytes("1111111111111111111111111111111111111111111111111111111111111111");
const BOT_SK = hexToBytes("2222222222222222222222222222222222222222222222222222222222222222");
const ATTACKER_SK = hexToBytes("3333333333333333333333333333333333333333333333333333333333333333");
const OWNER_PK = getPublicKey(OWNER_SK);
const BOT_PK = getPublicKey(BOT_SK);
const ATTACKER_PK = getPublicKey(ATTACKER_SK);
const OWNER_NPUB = nip19.npubEncode(OWNER_PK);
const BOT_NPUB = nip19.npubEncode(BOT_PK);

const WS_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_WS_ID = "22222222-2222-4222-8222-222222222222";

function createTestBroker(opts: {
  protectedState?: WorkspaceE1ProtectedStatePersistence;
  authorizeE1RecordRead?: (input: any) => boolean;
  processIsolated?: boolean;
  auditEntries?: any[];
} = {}) {
  const sessionId = "sess-enc04-gate";
  const botRecord = {
    id: "bot-key-1",
    userNpub: OWNER_NPUB,
    botNpub: BOT_NPUB,
    botPubkeyHex: BOT_PK,
    displayName: "Enc Test Bot",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as any;
  const broker = new CapabilityBroker({
    getSession: (id) => id === sessionId ? ({
      id,
      npub: OWNER_NPUB,
      status: "running",
      metadata: { flightdeckWorkspaceId: WS_ID, agentChatBotNpub: BOT_NPUB },
    } as any) : null,
    botKeyStore: {
      getActiveKeyForUser: () => botRecord,
      getActiveKeyForBotNpub: (npub) => (npub === BOT_NPUB ? botRecord : null),
    },
    keyVault: {
      withKey: async (_rec: any, fn: (key: Uint8Array) => any) => await fn(BOT_SK),
    },
    workspaceE1ProtectedState: opts.protectedState ?? null,
    workspaceE1ProcessIsolated: opts.processIsolated ?? false,
    authorizeE1RecordRead: opts.authorizeE1RecordRead ?? null,
    audit: (entry) => opts.auditEntries?.push(entry),
  });

  const policy = buildDefaultAgentCapabilityPolicy({
    towerUrl: "http://127.0.0.1:3199",
    autopilotUrl: "http://127.0.0.1:3699",
    ownerNpub: OWNER_NPUB,
    workspaceId: WS_ID,
    mode: "full-agent", // includes allowAnyKind=true and decryptPeers=["*"]
  });
  const issued = broker.issueSessionCapability({
    sessionId,
    ownerNpub: OWNER_NPUB,
    botNpub: BOT_NPUB,
    workspaceId: WS_ID,
    policy,
  });

  let nonceSeq = 0;
  const call = async (path: string, method: "GET" | "POST", body?: Record<string, unknown>) => {
    const url = new URL(`http://127.0.0.1:3699${path}`);
    nonceSeq += 1;
    const req = new Request(url.toString(), {
      method,
      headers: {
        authorization: `Bearer ${issued.token}`,
        "x-wingman-capability-nonce": `enc04-test-nonce-${String(nonceSeq).padStart(8, "0")}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const res = await broker.handle(req, url, method);
    if (!res) throw new Error(`Broker did not handle ${path}`);
    return res;
  };

  // Trusted control plane (owner principal) and in-process custody calls replace the former
  // session-capability custody routes, which now refuse every model/session caller.
  const expectations = new WorkspaceE1ExpectationStore(":memory:");
  const controlPlane = new WorkspaceE1ControlPlane({
    custody: broker.workspaceE1Custody,
    expectations,
    botKeyStore: { getActiveKeyForBotNpub: (npub) => (npub === BOT_NPUB ? botRecord : null) },
    keyVault: { withKey: async (_rec, fn) => await fn(new Uint8Array(BOT_SK)) },
  });
  const asResponse = async (fn: () => Promise<unknown>) => {
    try {
      return Response.json(await fn());
    } catch (error) {
      if (error instanceof E1Error) return Response.json({ error: error.message, code: error.code }, { status: error.httpStatus });
      return Response.json({ error: String(error) }, { status: 400 });
    }
  };
  const custodyCall = async (path: string, _method: "POST", body: Record<string, unknown> = {}) => {
    const op = path.split("/workspace-encryption/")[1]!;
    const { sessionId: _ignored, ...rest } = body;
    if (op === "encrypt-write") {
      return await asResponse(() => broker.workspaceE1Custody.encryptAndSignWrite({
        ...(rest as any), botPubkeyHex: BOT_PK, botSecretKey: new Uint8Array(BOT_SK), boundWorkspaceId: WS_ID,
      }));
    }
    if (op === "decrypt-content") {
      return await asResponse(() => broker.workspaceE1Custody.decryptContent({
        ...(rest as any), botPubkeyHex: BOT_PK, sessionId, boundWorkspaceId: WS_ID,
        requireRecordAuthority: true, requireStructuredPayload: true,
      }));
    }
    const url = new URL(`http://127.0.0.1:3699/api/workspace-encryption/control/${op}`);
    const req = new Request(url.toString(), { method: "POST", body: JSON.stringify({ botNpub: BOT_NPUB, workspaceId: WS_ID, ...rest }) });
    return (await controlPlane.handle(req, url, "POST", { ownerNpub: OWNER_NPUB, via: "owner" }))!;
  };

  return { broker, sessionId, token: issued.token, botRecord, call, custodyCall, controlPlane, expectations };
}

async function setupWorkspaceAndInvite() {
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
  });
  const inv = ownerRing.createInviteAnchor({
    workspace_uuid: WS_ID,
    inviterSecretKey: OWNER_SK,
    anchor_mode: "known_recipient",
    binding_mode: "oob_secret_hmac",
    recipient_pubkey: BOT_PK,
  });
  return { ownerRing, init, inv };
}

describe("ENC-04/09 Autopilot broker, custody, alternate sign paths, and protected state gates", () => {
  test("denies kinds 9338/9339/9340 and structure-aware nstack-* markers across ALL signing paths", async () => {
    const { sessionId, call } = createTestBroker();

    // 1. CapabilityBroker /nostr-event even under full-agent allowAnyKind=true
    for (const kind of [9338, 9339, 9340]) {
      const res = await call("/api/mcp/capabilities/nostr-event", "POST", {
        sessionId,
        event: { kind, content: "hello", tags: [] },
      });
      expect(res.status).toBe(403);
    }
    // Protocol tag, plain JSON prefix, whitespace prefix, AND unicode-escaped JSON marker all denied!
    for (const badEvent of [
      { kind: 1, content: "hello", tags: [["protocol", "nstack-write-v1"]] },
      { kind: 1, content: '["nstack-write","1"]', tags: [] },
      { kind: 1, content: '  [ "nstack-policy" , "1" ]', tags: [] },
      { kind: 1, content: '["\\u006estack-key-grant","1"]', tags: [] },
    ]) {
      const res = await call("/api/mcp/capabilities/nostr-event", "POST", { sessionId, event: badEvent });
      expect(res.status).toBe(403);
    }
    // Normal kind 1 note still succeeds
    const okRes = await call("/api/mcp/capabilities/nostr-event", "POST", {
      sessionId,
      event: { kind: 1, content: "ordinary public note", tags: [] },
    });
    expect(okRes.status).toBe(200);

    // 2. MCP tools nostr_sign_event and nostr_publish_event route through broker and reject 9338/9339/9340
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        const { broker, token } = createTestBroker();
        // Forward with valid token from our test broker
        const forwarded = new Request(req.url, {
          method: req.method,
          headers: {
            authorization: `Bearer ${token}`,
            "x-wingman-capability-nonce": req.headers.get("x-wingman-capability-nonce") || `mcp-fwd-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            "content-type": "application/json",
          },
          body: await req.text(),
        });
        return (await broker.handle(forwarded, url, req.method)) ?? new Response("Not found", { status: 404 });
      },
    });
    const prevCap = process.env.WINGMAN_CAPABILITY;
    try {
      process.env.WINGMAN_CAPABILITY = "placeholder-overridden-by-test-server";
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const signRes = await handleNostrSignEvent({ kind: 9339, content: "[]", tags: [] }, baseUrl, sessionId);
      expect(signRes.isError).toBe(true);
      const pubRes = await handleNostrPublishEvent({ kind: 9340, content: "[]", tags: [] }, baseUrl, sessionId);
      expect(pubRes.isError).toBe(true);
    } finally {
      if (prevCap === undefined) delete process.env.WINGMAN_CAPABILITY;
      else process.env.WINGMAN_CAPABILITY = prevCap;
      server.stop(true);
    }

    // 3. use_secret(operation="sign") including kindMode="all"
    expect(() => normalizeSecretPolicy({
      identities: [BOT_NPUB],
      pipelines: { enabled: false, mode: "selected", ids: [] },
      agents: { enabled: true, mode: "all", ids: [] },
      allowExport: false,
      kindMode: "selected",
      kindRules: [{ kind: 9339, maxContentBytes: 1024, maxTags: 4, maxTagBytes: 512, allowedTagNames: ["protocol"] }],
    })).toThrow();
    const allPolicy = normalizeSecretPolicy({
      identities: [BOT_NPUB],
      pipelines: { enabled: false, mode: "selected", ids: [] },
      agents: { enabled: true, mode: "all", ids: [] },
      allowExport: false,
      kindMode: "all",
      kindRules: [],
    });
    for (const kind of [9338, 9339, 9340]) {
      expect(() => signSecretEvent(BOT_SK, { kind, content: "x", tags: [] }, allPolicy)).toThrow("event_policy_denied");
    }
    expect(() => signSecretEvent(BOT_SK, { kind: 1, content: '["\\u006estack-write","1"]', tags: [] }, allPolicy)).toThrow("event_policy_denied");

    // 4. validateSigningPolicyDraft refuses 9338/9339/9340
    for (const kind of [9338, 9339, 9340]) {
      expect(() => validateSigningPolicyDraft({
        id: "enc-attempt",
        name: "Attempt",
        description: "Must fail",
        enabled: true,
        operations: ["nostr.sign"],
        eventKinds: [kind],
        nostrKindRules: [],
        nip98Targets: [],
        assignments: { profileIds: [], workspaceIds: [] },
      })).toThrow("reserved workspace encryption kinds");
    }

    // 5. Internal signing API (/api/internal/signing/nostr-event) blocks 9338/9339/9340 & nstack-*
    const nowSec = Math.floor(Date.now() / 1000);
    const { mintSigningCapabilityToken } = await import("./capability-token");
    const secret = "test-internal-signing-secret-0123456789";
    const internalToken = mintSigningCapabilityToken(secret, {
      ttlSeconds: 300,
      nostr: { kinds: [1, 9338, 9339, 9340] },
    });
    const signingCtx = {
      signingSecret: secret,
      getInstanceIdentity: () => ({ secretKey: BOT_SK, pubkeyHex: BOT_PK, npub: BOT_NPUB }),
      getSession: (id: string) => (id === sessionId ? { id, status: "running" } : null),
    } as any;
    for (const kind of [9338, 9339, 9340]) {
      const req = new Request("http://127.0.0.1:3699/api/internal/signing/nostr-event", {
        method: "POST",
        headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
        body: JSON.stringify({ sessionId, event: { kind, content: "x", tags: [] } }),
      });
      const res = await handleSigningApi(req, new URL(req.url), "POST", signingCtx);
      expect(res?.status).toBe(403);
    }
    const reqNstack = new Request("http://127.0.0.1:3699/api/internal/signing/nostr-event", {
      method: "POST",
      headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId, event: { kind: 1, content: '["\\u006estack-write","1"]', tags: [] } }),
    });
    expect((await handleSigningApi(reqNstack, new URL(reqNstack.url), "POST", signingCtx))?.status).toBe(403);

    // 6. ApplicationSigner denies 9338/9339/9340 registration, nstack-* sign_event, AND structure-aware nip44_decrypt
    const dir = mkdtempSync(join(tmpdir(), "app-signer-e1-"));
    try {
      const botRecord = { id: "bot-key-1", userNpub: OWNER_NPUB, botNpub: BOT_NPUB, botPubkeyHex: BOT_PK } as any;
      const signer = new ApplicationSigner(
        join(dir, "grants.db"),
        (npub) => (npub === BOT_NPUB ? botRecord : null),
        { withKey: async (_r, fn) => await fn(BOT_SK) },
      );
      for (const kind of [9338, 9339, 9340]) {
        expect(() => signer.register(OWNER_NPUB, BOT_NPUB, BOT_PK, {
          methods: ["sign_event"],
          kindRules: [{ kind, maxContentBytes: 1024, maxTags: 4, maxTagBytes: 512, allowedTagNames: ["protocol"] }],
          peers: [],
        })).toThrow("invalid_policy");
      }
      const { credential } = signer.register(OWNER_NPUB, BOT_NPUB, BOT_PK, {
        methods: ["sign_event", "nip44_decrypt"],
        kindRules: [{ kind: 1, maxContentBytes: 1024, maxTags: 4, maxTagBytes: 512, allowedTagNames: ["protocol"] }],
        peers: [OWNER_PK],
      });
      const unsigned = { kind: 1, pubkey: BOT_PK, created_at: nowSec, tags: [["protocol", "nstack-write-v1"]], content: "x" };
      await expect(signer.execute({
        id: "req-1", credential, method: "sign_event",
        params: { event: { ...unsigned, id: getEventHash(unsigned) } },
      })).rejects.toThrow("kind_denied");

      // Structure-aware unicode escape & whitespace bypass attempts in nip44_decrypt MUST fail
      for (const badPlain of [
        '["nstack-key-bag","1","secret"]',
        '  [ "\\u006estack-key-bag", "1", "secret" ]',
        JSON.stringify({ wrapped: ["nstack-key-bag", "1"] }),
        JSON.stringify({ key_b64url: "AAAA" }),
      ]) {
        const ct = nip44Encrypt(badPlain, OWNER_SK, BOT_PK);
        await expect(signer.execute({
          id: `req-bad-${Math.random()}`, credential, method: "nip44_decrypt",
          params: { peer: OWNER_PK, text: ct },
        })).rejects.toThrow("payload_denied");
      }
      // Normal non-nstack NIP-44 decrypt still succeeds
      const normalCt = nip44Encrypt("ordinary hello", OWNER_SK, BOT_PK);
      expect(await signer.execute({
        id: "req-ok", credential, method: "nip44_decrypt",
        params: { peer: OWNER_PK, text: normalCt },
      })).toBe("ordinary hello");
      signer.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("typed sign_recipient_proof + pinned install_workspace_grant + protected state recovery + strict decrypt authority + zero key leaks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "e1-custody-state-"));
    try {
      const protectedState = createFileProtectedStatePersistence(join(dir, "state"));

      let allowRecordRead = true;
      const auditEntries: any[] = [];
      const { broker, sessionId, call, custodyCall, expectations } = createTestBroker({
        protectedState,
        authorizeE1RecordRead: () => allowRecordRead,
        auditEntries,
      });

      const { ownerRing, init, inv } = await setupWorkspaceAndInvite();
      const chanId = randomUuidV4();

      // 1. Bot signs recipient proof via dedicated typed op (Opus N3); bot signs itself (never owner)
      const rpRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/sign-recipient-proof", "POST", {
        sessionId,
        anchorEvent: inv.anchorEvent,
        inviteSecretHex: bytesToHex(inv.inviteSecret!),
      });
      expect(rpRes.status).toBe(200);
      const rpData = await rpRes.json() as any;
      expect(rpData.event.kind).toBe(9340);
      expect(rpData.event.pubkey).toBe(BOT_PK);
      expect(rpData.event.tags).toEqual([["protocol", "nstack-recipient-proof-v1"]]);

      // Rejects trying to pass a policy event to sign-recipient-proof
      const badRp = await custodyCall("/api/mcp/capabilities/workspace-encryption/sign-recipient-proof", "POST", {
        sessionId,
        anchorEvent: init.policyEvent,
      });
      expect(badRp.status).toBe(422);

      // 2. Owner issues grant G
      const granted = await ownerRing.issueInviteKeyGrants({
        workspace_uuid: WS_ID,
        inviterSecretKey: OWNER_SK,
        anchorEvent: inv.anchorEvent,
        recipientProofEvent: rpData.event,
        inviteSecret: inv.inviteSecret!,
      });
      const grantEvent = granted.grantEvents[0]!;
      const grantCiphertext = JSON.parse(grantEvent.content)[12] as string;

      // 3. Generic nip44_decrypt MUST reject grant ciphertext even BEFORE install + unicode-escaped keybag
      expect((await call("/api/mcp/capabilities/nip44/decrypt", "POST", {
        sessionId, ciphertext: grantCiphertext, senderPubkey: OWNER_PK,
      })).status).toBe(403);
      const escapedBagCt = nip44Encrypt('  [ "\\u006estack-key-bag" , "1" ]', OWNER_SK, BOT_PK);
      expect((await call("/api/mcp/capabilities/nip44/decrypt", "POST", {
        sessionId, ciphertext: escapedBagCt, senderPubkey: OWNER_PK,
      })).status).toBe(403);

      // 4. Forged / unpinned grant MUST fail closed (no trust pin -> 409 recipient_unverified)
      const unpinnedRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/install-grant", "POST", {
        sessionId,
        grantEvent,
        epochEvents: [init.epochEvent],
        policyEvent: init.policyEvent,
      });
      expect(unpinnedRes.status).toBe(409);

      // Swapped inviter pin MUST fail closed
      const swappedPinRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/install-grant", "POST", {
        sessionId,
        grantEvent,
        epochEvents: [init.epochEvent],
        policyEvent: init.policyEvent,
        trust: {
          kind: "invite",
          pin: {
            inviter_pubkey: ATTACKER_PK,
            anchor_event_id: inv.anchorEvent.id,
            key_commitment: JSON.parse(init.epochEvent.content)[5],
          },
          anchorEvent: inv.anchorEvent,
          recipientProofEvent: rpData.event,
        },
      });
      expect(swappedPinRes.status).toBe(409);

      // 5. Valid pinned install_workspace_grant succeeds, returns ZERO key bytes, and persists protected state
      const validTrust = {
        kind: "invite" as const,
        pin: {
          inviter_pubkey: OWNER_PK,
          anchor_event_id: inv.anchorEvent.id,
          key_commitment: JSON.parse(init.epochEvent.content)[5] as string,
        },
        anchorEvent: inv.anchorEvent,
        recipientProofEvent: rpData.event,
      };
      const installRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/install-grant", "POST", {
        sessionId,
        grantEvent,
        epochEvents: [init.epochEvent],
        policyEvent: init.policyEvent,
        trust: validTrust,
      });
      expect(installRes.status).toBe(200);
      expect(expectations.isEncryptedExpected(WS_ID)).toBe(true);

      // Session capabilities (and therefore the model) can never reach custody mutation/decrypt routes.
      for (const route of ["install-grant", "apply-policy", "sign-recipient-proof", "lock", "encrypt-write", "decrypt-content"]) {
        const denied = await call(`/api/mcp/capabilities/workspace-encryption/${route}`, "POST", { sessionId, grantEvent, trust: {} });
        expect(denied.status).toBe(403);
        expect((await denied.json() as any).code).toBe("workspace_e1_control_plane_only");
      }
      const installBody = await installRes.json() as any;
      expect(installBody.status).toBe("installed");
      expect(installBody.epochs_installed).toEqual(["1"]);
      expect(installBody.custodyIsolation).toEqual({
        processIsolated: false,
        strongShellIsolationSupported: false,
        genericShellBlocked: true,
      });
      expect(JSON.stringify(installBody)).not.toContain("keyBytes");
      expect(JSON.stringify(broker.workspaceE1Custody)).not.toContain("keyBytes");
      expect(inspect(broker.workspaceE1Custody)).not.toContain("keyBytes");

      // Registered grant ciphertext STILL blocked by generic nip44_decrypt after install
      expect((await call("/api/mcp/capabilities/nip44/decrypt", "POST", {
        sessionId, ciphertext: grantCiphertext, senderPubkey: OWNER_PK,
      })).status).toBe(403);

      // 6. Encrypt & decrypt structured e1-private-payloads-v1 message inside custody
      const recId = randomUuidV4();
      const writeId = randomUuidV4();
      const payloadUtf8 = new TextDecoder().decode(encodeMessagePayload({
        body: "Encrypted bot reply from broker custody",
        mentions: [],
        thread_title: "",
        metadata: {},
      }));
      const encRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/encrypt-write", "POST", {
        sessionId,
        workspace_uuid: WS_ID,
        app_namespace: "flightdeck",
        family: "message",
        record_uuid: recId,
        revision_write_uuid: writeId,
        purpose: "record",
        channel_uuid: chanId,
        thread_uuid: "",
        scope_uuid: "",
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: "none",
        operation: "create",
        plaintextUtf8: payloadUtf8,
      });
      expect(encRes.status).toBe(200);
      const encData = await encRes.json() as any;
      expect(encData.m_event.kind).toBe(9338);
      expect(encData.m_event.pubkey).toBe(BOT_PK);
      expect(encData.container_utf8).not.toContain("Encrypted bot reply");

      // Cross-workspace encrypt attempt MUST fail closed
      const crossWsRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/encrypt-write", "POST", {
        sessionId,
        workspace_uuid: OTHER_WS_ID,
        app_namespace: "flightdeck",
        family: "message",
        purpose: "record",
        channel_uuid: chanId,
        thread_uuid: "",
        scope_uuid: "",
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: "none",
        operation: "create",
        plaintextUtf8: payloadUtf8,
      });
      expect(crossWsRes.status).toBe(409);

      // Unsupported family (`file`) & scheduled `I` (`trigger_revision`) MUST fail closed with 409 unsupported_crypto_capability
      const fileRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/encrypt-write", "POST", {
        sessionId,
        workspace_uuid: WS_ID,
        app_namespace: "flightdeck",
        family: "file",
        purpose: "file",
        channel_uuid: chanId,
        thread_uuid: "",
        scope_uuid: "",
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: "none",
        operation: "create",
        plaintextUtf8: "x",
      });
      expect(fileRes.status).toBe(409);
      expect((await fileRes.json() as any).code).toBe(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);

      const schedWriteRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/encrypt-write", "POST", {
        sessionId,
        workspace_uuid: WS_ID,
        app_namespace: "flightdeck",
        family: "message",
        purpose: "record",
        channel_uuid: chanId,
        thread_uuid: "",
        scope_uuid: "",
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: "none",
        operation: "create",
        plaintextUtf8: payloadUtf8,
        instruction: {
          recipients: [["agent", BOT_PK, "explicit_mention", ""]],
          trigger_revision: randomUuidV4(),
        },
      });
      expect(schedWriteRes.status).toBe(409);
      expect((await schedWriteRes.json() as any).code).toBe(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY);

      // Decrypt requires mandatory mEvent + record authority + valid pilot purpose!
      const expectedContext = {
        workspace_uuid: WS_ID,
        app_namespace: "flightdeck",
        family: "message",
        record_uuid: recId,
        revision_write_uuid: writeId,
        purpose: "record",
        channel_uuid: chanId,
        thread_uuid: "",
        scope_uuid: "",
        parent_family: "",
        parent_record_uuid: "",
        thread_mode: "none",
      };

      // Missing mEvent -> 422
      expect((await custodyCall("/api/mcp/capabilities/workspace-encryption/decrypt-content", "POST", {
        sessionId, container_utf8: encData.container_utf8, expectedContext,
      })).status).toBe(422);

      // Denied record authority -> 403
      allowRecordRead = false;
      expect((await custodyCall("/api/mcp/capabilities/workspace-encryption/decrypt-content", "POST", {
        sessionId, container_utf8: encData.container_utf8, mEvent: encData.m_event, expectedContext,
      })).status).toBe(403);
      allowRecordRead = true;

      // Disallowed custody purpose (`recovery`) -> rejected
      expect((await custodyCall("/api/mcp/capabilities/workspace-encryption/decrypt-content", "POST", {
        sessionId, container_utf8: encData.container_utf8, mEvent: encData.m_event,
        expectedContext: { ...expectedContext, purpose: "recovery" },
      })).status).toBe(409);

      // Authorized decrypt succeeds
      const decRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/decrypt-content", "POST", {
        sessionId, container_utf8: encData.container_utf8, mEvent: encData.m_event, expectedContext,
      });
      expect(decRes.status).toBe(200);
      expect((await decRes.json() as any).plaintext_utf8).toBe(payloadUtf8);

      // 7. Lock custody -> keys zeroized -> decrypt fails with 409 missing_epoch_key
      const lockRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/lock", "POST", { sessionId });
      expect(lockRes.status).toBe(200);
      const lockedDecRes = await custodyCall("/api/mcp/capabilities/workspace-encryption/decrypt-content", "POST", {
        sessionId, container_utf8: encData.container_utf8, mEvent: encData.m_event, expectedContext,
      });
      expect(lockedDecRes.status).toBe(409);
      expect((await lockedDecRes.json() as any).code).toBe(E1_ERROR_CODES.MISSING_EPOCH_KEY);

      // 8. Protected state recovery across restart succeeds + rejects rollback & tamper!
      const restored = await broker.workspaceE1Custody.restoreProtectedState({
        botPubkeyHex: BOT_PK,
        workspaceUuid: WS_ID,
      });
      expect(restored.lock_state).toBe("unlocked");
      expect(restored.held_epochs).toEqual(["1"]);

      // Decrypt works again after restore!
      const afterRestoreDec = await custodyCall("/api/mcp/capabilities/workspace-encryption/decrypt-content", "POST", {
        sessionId, container_utf8: encData.container_utf8, mEvent: encData.m_event, expectedContext,
      });
      expect(afterRestoreDec.status).toBe(200);

      // Rollback below minimumPolicyGeneration rejected
      await expect(broker.workspaceE1Custody.restoreProtectedState({
        botPubkeyHex: BOT_PK,
        workspaceUuid: WS_ID,
        minimumPolicyGeneration: 2,
      })).rejects.toThrow();

      // Tampered protected state blob fails closed and wipes in-memory state
      const stateFile = join(dir, "state", `${BOT_PK}.${WS_ID}.e1state`);
      const origBlob = readFileSync(stateFile, "utf8");
      writeFileSync(stateFile, origBlob.replace(origBlob.slice(-8, -3), "AAAAA"), { mode: 0o600 });
      await expect(broker.workspaceE1Custody.restoreProtectedState({
        botPubkeyHex: BOT_PK,
        workspaceUuid: WS_ID,
      })).rejects.toThrow();

      // 9. Opus F8 shell enforcement: strongShellIsolationSupported=false actively blocks shell!
      const shellBlocked = evaluateEncryptedShellAccess({
        encryptedWorkspace: true,
        processIsolated: false,
        shellRequested: true,
      });
      expect(shellBlocked.allowed).toBe(false);
      expect(shellBlocked.status).toBe(403);
      expect(shellBlocked.code).toBe("encrypted_shell_isolation_required");

      // Standard workspace shell still allowed
      expect(evaluateEncryptedShellAccess({
        encryptedWorkspace: false,
        processIsolated: false,
        shellRequested: true,
      }).allowed).toBe(true);

      // Zero raw secret material in audit logs
      const auditDump = JSON.stringify(auditEntries);
      expect(auditDump).not.toContain(bytesToHex(BOT_SK));
      expect(auditDump).not.toContain(bytesToHex(OWNER_SK));
      expect(auditDump).not.toContain("Encrypted bot reply");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
