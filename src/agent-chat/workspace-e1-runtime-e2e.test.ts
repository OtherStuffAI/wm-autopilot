import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, decodeBase64Url, parseInstructionEvent, verifyInviteAnchorEvent, verifyWriteManifestEvent } from "../crypto/workspace-e1.ts";
import { restrictedHostRouteRefusal } from "../server/e1-restricted-host-routes";
import { decodeMessagePayload } from "../crypto/e1-private-payloads.ts";
import { E1_PI_TOOL_NAMES } from "../agents/pi-e1/e1-pi-tool-contract.ts";
import { resolveE1PiBinaries } from "../agents/pi-e1/restricted-pi-runtime.ts";
import { E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED } from "../agents/pi-e1/restricted-pi-launcher.ts";
import { CapabilityBroker } from "../signing/capability-broker";
import { WorkspaceE1ControlPlane } from "../signing/workspace-e1-control-plane";
import { createWingmanMcpApiHandler } from "../mcp/wingman-api";
import { gateMcpCaller } from "../server/mcp-caller-gate";
import { handleWingmanMcpRoute } from "../server/wingman-mcp-route";
import { createWorkspaceE1ToolGateway, digestRecordEventIds, type E1ToolAuditEntry } from "../flightdeck-pg/workspace-e1-tool-gateway";
import { E1ExecutorRegistry, RestrictedPiE1ModelRunner } from "./workspace-e1-executor";
import { DeterministicE1ModelRunner, E1_DETERMINISTIC_HOLD_FILE, E1_REASONER_DETERMINISTIC } from "./workspace-e1-deterministic-runner";
import { WorkspaceE1ExecutionStore } from "./workspace-e1-execution-store";
import { WorkspaceE1ExpectationStore } from "./workspace-e1-expectation-store";
import { WorkspaceE1PendingInviteStore, type WorkspaceE1PendingInvites } from "./workspace-e1-pending-invite-store";
import { WorkspaceE1NStackClient, type E1TowerContext } from "./workspace-e1-nstack-client";
import { WorkspaceE1SubscriptionRuntime } from "./workspace-e1-subscription-runtime";
import type { WorkspaceE1ModelRunner } from "./workspace-e1-dispatch";
import { createFileProtectedStatePersistence } from "../signing/workspace-e1-protected-state";
import {
  BOT_NPUB, BOT_PK, BOT_SK, CHAN_ID, OWNER_NPUB, OWNER_PK, OWNER_SK, WS_ID,
  admitOwnerMessage, createOwnerMentionMessage, createOwnerWorkspace, publishPolicyChange, startNStackDouble,
} from "./workspace-e1-runtime.test-helper";

/**
 * Actual runtime wiring for encrypted dispatch: subscription runtime poll -> NStack client ->
 * custody verification -> ephemeral restricted Pi (real pi-acp + launcher + Pi 0.83) -> extension ->
 * real `/api/mcp/wingman/flightdeck` route (caller gate, capability proof, MCP handler, tool gateway)
 * -> encrypted reply. NStack and the model endpoint are in-test HTTP doubles.
 */

const PI_ACP_CLI = fileURLToPath(new URL("../../node_modules/.bin/pi-acp", import.meta.url));
const CANARY = "PLAINTEXT-CANARY-alpha-99";
const REPLY = "ENCRYPTED-REPLY-OK";

function pinnedPiAvailable(): boolean {
  try { resolveE1PiBinaries(process.env); return true; } catch { return false; }
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function startModelDouble(onRequest?: (count: number) => void) {
  const requests: any[] = [];
  const sse = (chunks: unknown[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  const base = { id: "x", object: "chat.completion.chunk", created: 0, model: "probe" };
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/chat/completions")) return Response.json({ data: [{ id: "probe" }] });
      requests.push(await req.json());
      onRequest?.(requests.length);
      if (requests.length === 1) {
        return sse([{ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "flightdeck_thread_read", arguments: "{\"limit\":10}" } }] }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]);
      }
      return sse([{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: REPLY }, finish_reason: "stop" }] }]);
    },
  });
  cleanups.push(() => server.stop(true));
  return { requests, url: `http://127.0.0.1:${server.port}` };
}

type SseChunk = Record<string, unknown>;
const CHUNK_BASE = { id: "x", object: "chat.completion.chunk", created: 0, model: "probe" };
const textChunks = (content: string, finish: string): SseChunk[] => [
  { ...CHUNK_BASE, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
  { ...CHUNK_BASE, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
];
const toolCallChunks = (finish: string): SseChunk[] => [
  { ...CHUNK_BASE, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "flightdeck_thread_read", arguments: "{\"limit\":10}" } }] }, finish_reason: null }] },
  { ...CHUNK_BASE, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
];

/** Model double answering request n (1-based) with script(n); the last entry repeats. */
function startScriptedModelDouble(script: Array<SseChunk[]>) {
  const requests: any[] = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/chat/completions")) return Response.json({ data: [{ id: "probe" }] });
      requests.push(await req.json());
      const chunks = script[Math.min(requests.length, script.length) - 1]!;
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { requests, url: `http://127.0.0.1:${server.port}` };
}

interface BuildOptions {
  modelUrl: string;
  /** Isolation-run Pi tool policy for the executor model config (absent = Pi defaults). */
  toolPolicy?: typeof E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED;
  dataDir: string;
  installGrant?: boolean;
  /** Native (ProcessManager-style) sessions visible to the broker/MCP handler but never executors. */
  nativeSessions?: Map<string, any>;
  /** Stub model runner for drain/lifecycle tests where the model is not under test. */
  runnerFactory?: () => WorkspaceE1ModelRunner;
  protectedStateDir?: string;
  isolatedHostRefusal?: () => string | null;
  owner?: Awaited<ReturnType<typeof createOwnerWorkspace>>;
  /** Override the durable invite store (e.g. one whose writes fail). */
  pendingInvites?: WorkspaceE1PendingInvites;
  /** Trusted subscription origin override for invite origin-binding tests. */
  subscriptionOrigin?: string;
  /** Isolated qualification: the deterministic reasoner (no model) on the same real executor wiring. */
  reasoner?: "deterministic";
  /** Observes each real tool audit entry (e.g. to revoke authority between the read and the reply effect). */
  onToolAudit?: (entry: E1ToolAuditEntry) => void;
  /** Collects issued executor capability tokens (to prove revocation after the turn). */
  capturedTokens?: string[];
  /** Restart-proof hold file for the deterministic runner. */
  holdPath?: string;
}

async function buildRuntime(opts: BuildOptions) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const owner = opts.owner ?? await createOwnerWorkspace(nowSeconds);
  const native = opts.nativeSessions ?? new Map<string, any>();
  const nstack = startNStackDouble({ policyEventId: owner.init.policyEvent.id, members: [OWNER_PK, BOT_PK] });
  cleanups.push(nstack.stop);
  const executors = new E1ExecutorRegistry();
  const botRecord = { id: "bot-key", userNpub: OWNER_NPUB, botNpub: BOT_NPUB, botPubkeyHex: BOT_PK } as any;
  const keyVault = { withKey: async (_record: any, fn: (key: Uint8Array) => any) => await fn(new Uint8Array(BOT_SK)) };
  const broker = new CapabilityBroker({
    getSession: (id: string) => executors.get(id) ?? native.get(id) ?? null,
    workspaceE1ProtectedState: opts.protectedStateDir ? createFileProtectedStatePersistence(opts.protectedStateDir) : null,
    botKeyStore: { getActiveKeyForUser: () => botRecord, getActiveKeyForBotNpub: (npub: string) => (npub === BOT_NPUB ? botRecord : null) },
    keyVault,
  } as any);
  const expectations = new WorkspaceE1ExpectationStore(join(opts.dataDir, "workspace-e1.db"));
  const store = new WorkspaceE1ExecutionStore(join(opts.dataDir, "workspace-e1.db"));
  const inviteStore = new WorkspaceE1PendingInviteStore(join(opts.dataDir, "workspace-e1.db"));
  const pendingInvites = opts.pendingInvites ?? inviteStore;
  cleanups.push(() => { expectations.close(); store.close(); inviteStore.close(); });
  const controlPlane = new WorkspaceE1ControlPlane({
    custody: broker.workspaceE1Custody, expectations, keyVault, isolatedHostRefusal: opts.isolatedHostRefusal,
    botKeyStore: { getActiveKeyForBotNpub: (npub) => (npub === BOT_NPUB ? botRecord : null) },
    invites: {
      pendingInvites,
      // The single trusted subscription for (owner, bot, workspace); its transport is the only one used.
      findTrustedSubscriptions: ({ ownerNpub, botNpub, workspaceId }) => ownerNpub === OWNER_NPUB && botNpub === BOT_NPUB && workspaceId === WS_ID
        ? [{ backendBaseUrl: opts.subscriptionOrigin ?? nstack.url, context: towerContext }] : [],
    },
  });

  if (opts.installGrant !== false) {
    const proof = await controlPlane.signRecipientProof(botRecord, WS_ID, { anchorEvent: owner.invite.anchorEvent, inviteSecretHex: bytesToHex(owner.invite.inviteSecret!) });
    const granted = await owner.ownerRing.issueInviteKeyGrants({ workspace_uuid: WS_ID, inviterSecretKey: new Uint8Array(32).fill(0x11), anchorEvent: owner.invite.anchorEvent, recipientProofEvent: proof.event, inviteSecret: owner.invite.inviteSecret! });
    await controlPlane.installGrant(botRecord, WS_ID, {
      grantEvent: granted.grantEvents[0], epochEvents: [owner.init.epochEvent], policyEvent: owner.init.policyEvent,
      trust: { kind: "invite", pin: { inviter_pubkey: OWNER_PK, anchor_event_id: owner.invite.anchorEvent.id, key_commitment: JSON.parse(owner.init.epochEvent.content)[5] }, anchorEvent: owner.invite.anchorEvent, recipientProofEvent: proof.event },
    });
  }

  const record = {
    subscriptionId: "sub-e1", workspaceId: WS_ID, towerServiceNpub: OWNER_NPUB, backendConnectionId: null, botNpub: BOT_NPUB,
    managedByNpub: OWNER_NPUB, backendBaseUrl: nstack.url, sourceAppNpub: OWNER_NPUB,
  } as any;
  const towerContext: E1TowerContext = { backendBaseUrl: nstack.url, appNpub: OWNER_NPUB, botIdentity: { botNpub: BOT_NPUB, botPubkeyHex: BOT_PK, botSecret: new Uint8Array(BOT_SK) } as any };

  const toolAudits: E1ToolAuditEntry[] = [];
  const toolGateway = createWorkspaceE1ToolGateway({
    custody: broker.workspaceE1Custody, isRegisteredExecutor: (id) => executors.has(id), getSession: (id) => executors.get(id),
    getRuntimeContext: () => towerContext, audit: (entry) => { toolAudits.push(entry); opts.onToolAudit?.(entry); },
    // Same wiring as workspace-e1-composition.ts.
    recordToolResult: (sessionId, action, status) => executors.recordToolResult(sessionId, action, status),
  });
  const mcpHandler = createWingmanMcpApiHandler({
    getSession: (id: string) => executors.get(id) ?? native.get(id) ?? null,
    listSessions: () => [],
    workspaceE1Tools: toolGateway,
    isWorkspaceE1Expected: (ws: string) => expectations.isEncryptedExpected(ws),
    isE1ExecutorSession: (id: string) => executors.has(id),
    resolveFlightDeckDirectContext: () => ({ subscriptionId: record.subscriptionId, backendBaseUrl: nstack.url, appNpub: OWNER_NPUB, botIdentity: towerContext.botIdentity }),
    getFlightDeckRuntimeContext: () => ({ ...towerContext, workspaceId: WS_ID }),
  } as any);
  const autopilot = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/mcp/capabilities/")) return (await broker.handle(req, url, req.method as any)) ?? new Response("not found", { status: 404 });
      return await handleWingmanMcpRoute(req, url, req.method, {
        mcpCallerGate: (request, u) => gateMcpCaller(request, u, { resolveBearerSession: (r) => broker.resolveBearerSession(r), isExecutorSession: (id) => executors.has(id) }),
        capabilityBrokerApiHandler: (request, u, method) => broker.handle(request, u, method as any),
        wingmanMcpApiHandler: (request, u, method) => mcpHandler(request, u, method),
      });
    },
  });
  cleanups.push(() => autopilot.stop(true));
  const autopilotUrl = `http://127.0.0.1:${autopilot.port}`;

  const runtime = new WorkspaceE1SubscriptionRuntime({
    expectations, store, custody: broker.workspaceE1Custody,
    // Loopback double: plain fetch, never the process-global Tower connection registry (data/wingman.db).
    createClient: (context) => new WorkspaceE1NStackClient({ ...context, backendConnectionId: null, subscriptionId: null }),
    pendingInvites,
    custodyInstallAllowed: () => (opts.isolatedHostRefusal?.() ?? null) === null,
    withBotSecretKey: async (_subscription, fn) => await fn(new Uint8Array(BOT_SK)),
    createModelRunner: (subscription) => opts.runnerFactory?.() ?? (opts.reasoner === "deterministic" ? new DeterministicE1ModelRunner({
      registry: executors, subscription, wingmanUrl: autopilotUrl, timeoutMs: 20_000, holdPath: opts.holdPath, holdPollMs: 20,
      issueCapability: (request) => { const issued = broker.issueSessionCapability(request); opts.capturedTokens?.push(issued.token); return issued; },
      revokeCapability: (sessionId) => { broker.revokeSession(sessionId); },
    }) : undefined) ?? new RestrictedPiE1ModelRunner({
      registry: executors, subscription,
      resolveModel: () => ({ baseUrl: `${opts.modelUrl}/v1`, modelId: "probe", ...(opts.toolPolicy ? { toolPolicy: opts.toolPolicy } : {}) }),
      resolveBinaries: () => resolveE1PiBinaries(process.env),
      piAcpCli: PI_ACP_CLI, wingmanUrl: autopilotUrl,
      issueCapability: (request) => broker.issueSessionCapability(request),
      revokeCapability: (sessionId) => { broker.revokeSession(sessionId); },
      timeoutMs: 40_000,
    }),
  });
  return { owner, nstack, broker, controlPlane, expectations, store, executors, runtime, record, towerContext, botRecord, autopilotUrl, nowSeconds, pendingInvites, toolAudits };
}

function scanDir(dir: string): string {
  return readdirSync(dir).map((name) => readFileSync(join(dir, name)).toString("latin1")).join("\n");
}

describe.skipIf(!pinnedPiAvailable())("E1 runtime: subscription poll -> restricted Pi -> typed MCP -> encrypted reply", () => {
  test("executes one admitted instruction end to end with encrypted reply, no addressing and no durable plaintext", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-runtime-e2e-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const model = startModelDouble();
    const rt = await buildRuntime({ modelUrl: model.url, dataDir });
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Please summarise ${CANARY} for @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, message);

    expect(rt.expectations.isEncryptedExpected(WS_ID)).toBe(true);
    expect(rt.runtime.legacyGate(rt.record)).toBe("drop");

    const result = await rt.runtime.poll(rt.record, rt.towerContext);
    expect(result).toEqual({ status: "encrypted", dispatched: 1, skipped: 0 });

    // Model saw only typed tools; its tool call went through the real route and returned decrypted thread content.
    expect(model.requests[0].tools.map((t: any) => t.function.name).sort()).toEqual([...E1_PI_TOOL_NAMES].sort());
    expect(JSON.stringify(model.requests[0].messages)).toContain(CANARY);
    expect(JSON.stringify(model.requests[1].messages)).toContain(CANARY);

    // Exactly one encrypted write, structural fields only, ciphertext only, no I / notify.
    expect(rt.nstack.state.writes).toHaveLength(1);
    const write = JSON.parse(rt.nstack.state.writes[0]!.bodyText);
    expect(Object.keys(write).sort()).toEqual(["create_thread", "e1", "expected_policy_generation"]);
    expect(write.create_thread).toBe(true);
    expect(write.e1.i_event).toBeUndefined();
    expect(rt.nstack.state.writes[0]!.bodyText).not.toContain(CANARY);
    expect(rt.nstack.state.writes[0]!.bodyText).not.toContain(REPLY);
    const manifest = verifyWriteManifestEvent(write.e1.m_event);
    expect(manifest.author_pubkey).toBe(BOT_PK);
    expect(manifest.notify_pubkeys).toEqual([]);
    expect(manifest.header.thread_mode).toBe("root");
    expect(manifest.header.thread_uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(manifest.header.channel_uuid).toBe(message.enc.header.channel_uuid);
    const decrypted = await rt.owner.ownerRing.decryptForWorkspace({
      workspace_uuid: WS_ID, epoch: manifest.header.epoch, containerBytes: decodeBase64Url(write.e1.container_b64url, { fieldName: "c" }),
      expectedContentDigest: manifest.content_digest,
      expectedContext: { ...manifest.header } as any,
    });
    const reply = decodeMessagePayload(decrypted.plaintext);
    expect(reply.body).toBe(REPLY);
    expect(reply.mentions).toEqual([]);

    // Opaque tool evidence: one real thread_read, record count and digest over signed revision ids only.
    expect(rt.toolAudits).toEqual([{
      sessionId: expect.stringMatching(/^e1-exec-/),
      execution_id: rt.store.getClaim(WS_ID, message.instructionUuid)!.execution_id,
      instruction_uuid: message.instructionUuid,
      action: "thread_read", status: 200, record_count: 1,
      records_digest: digestRecordEventIds([message.mEvent.id]),
    }]);
    // Canonical encoding: sha256 over the sorted lowercase hex ids joined by "\n".
    expect(digestRecordEventIds(["b".repeat(64), "a".repeat(64)])).toBe(new Bun.CryptoHasher("sha256").update(`${"a".repeat(64)}\n${"b".repeat(64)}`).digest("hex"));
    expect(JSON.stringify(rt.toolAudits)).not.toContain(CANARY);

    // Ephemeral executor is gone; second poll neither re-runs the model nor writes again.
    expect(rt.executors.listStatus()).toEqual([]);
    const again = await rt.runtime.poll(rt.record, rt.towerContext);
    expect(again).toEqual({ status: "encrypted", dispatched: 0, skipped: 1 });
    expect(model.requests).toHaveLength(2);
    expect(rt.nstack.state.writes).toHaveLength(1);

    // Durable stores hold opaque refs only.
    const bytes = scanDir(dataDir);
    expect(bytes).not.toContain(CANARY);
    expect(bytes).not.toContain(REPLY);
    expect(bytes).not.toContain(bytesToHex(BOT_SK));
  }, 60_000);

  test("thread_read enforces the signed bound thread: an injected same-channel row from another thread fails closed", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-runtime-thread-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const model = startModelDouble();
    const rt = await buildRuntime({ modelUrl: model.url, dataDir });
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Top-level ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, message);
    // A validly signed message in the SAME channel but another thread, returned by an untrusted server
    // in the channel-level listing.
    const OTHER_CANARY = "OTHER-THREAD-CANARY-zeta";
    const other = await createOwnerMentionMessage(rt.owner.ownerRing, `Elsewhere ${OTHER_CANARY}`, rt.nowSeconds, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
    rt.nstack.state.messages.push({ id: other.recordUuid, workspace_id: WS_ID, channel_id: message.enc.header.channel_uuid, thread_id: null,
      metadata: { e1: { v: 1, family: "message", m_event: other.mEvent, container_b64url: other.containerB64 } } });

    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect(JSON.stringify(model.requests)).not.toContain(OTHER_CANARY);
    // Non-OK call: audited with status, but zero records and no digest.
    expect(rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 422, record_count: 0, records_digest: null })]);
    expect(JSON.stringify(rt.toolAudits)).not.toContain(OTHER_CANARY);
  }, 60_000);

  test("thread_read bound to a thread rejects an injected top-level row from the same channel", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-runtime-thread-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const model = startModelDouble();
    const rt = await buildRuntime({ modelUrl: model.url, dataDir });
    const THREAD = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `In thread @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds, THREAD);
    admitOwnerMessage(rt.nstack.state, message);
    const TOP_CANARY = "TOP-LEVEL-CANARY-eta";
    const top = await createOwnerMentionMessage(rt.owner.ownerRing, `Top ${TOP_CANARY}`, rt.nowSeconds);
    rt.nstack.state.messages.push({ id: top.recordUuid, workspace_id: WS_ID, channel_id: message.enc.header.channel_uuid, thread_id: THREAD,
      metadata: { e1: { v: 1, family: "message", m_event: top.mEvent, container_b64url: top.containerB64 } } });

    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect(JSON.stringify(model.requests)).not.toContain(TOP_CANARY);
    expect(rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 422, record_count: 0, records_digest: null })]);
  }, 60_000);

  test("lock, restart without custody, standard downgrade and unknown state refuse with zero model calls or writes", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-runtime-neg-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const model = startModelDouble();
    const rt = await buildRuntime({ modelUrl: model.url, dataDir });
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Locked ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, message);

    // Model-callable lock no longer exists; the control plane lock wipes keys but not the expectation.
    rt.broker.workspaceE1Custody.lock(BOT_PK);
    expect((await rt.runtime.poll(rt.record, rt.towerContext)).status).toBe("encrypted");
    expect(rt.expectations.isEncryptedExpected(WS_ID)).toBe(true);
    expect(rt.runtime.legacyGate(rt.record)).toBe("drop");
    expect(rt.store.getInstructionOutcome(WS_ID, message.instructionUuid)).toBeNull(); // transient: retried after unlock

    // Restart: fresh custody and runtime over the same durable expectation DB.
    const restarted = await buildRuntime({ modelUrl: model.url, dataDir, installGrant: false });
    expect(restarted.expectations.isEncryptedExpected(WS_ID)).toBe(true);
    admitOwnerMessage(restarted.nstack.state, message);
    restarted.nstack.state.policyEventId = rt.nstack.state.policyEventId;
    expect((await restarted.runtime.poll(restarted.record, restarted.towerContext)).status).toBe("encrypted");

    // Server downgrade to standard and unknown state both refuse.
    restarted.nstack.state.mode = "standard";
    expect(await restarted.runtime.poll(restarted.record, restarted.towerContext)).toEqual({ status: "refused", reason: "server_reports_standard_for_encrypted_workspace" });
    restarted.nstack.state.mode = "encrypted_active";
    restarted.nstack.state.stateFailure = 500;
    expect((await restarted.runtime.poll(restarted.record, restarted.towerContext)).status).toBe("refused");

    expect(model.requests).toHaveLength(0);
    expect(rt.nstack.state.writes).toHaveLength(0);
    expect(restarted.nstack.state.writes).toHaveLength(0);
  }, 60_000);

  test("authority revoked before inference or before the reply effect yields no model call or no write", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-runtime-auth-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    let revokeOnModelCall: (() => void) | null = null;
    const model = startModelDouble(() => revokeOnModelCall?.());
    const rt = await buildRuntime({ modelUrl: model.url, dataDir });

    const first = await createOwnerMentionMessage(rt.owner.ownerRing, `Revoked ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, first);
    rt.nstack.state.members = [BOT_PK]; // author removed before inference
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.store.getInstructionOutcome(WS_ID, first.instructionUuid)).toBe("authority_lost");
    expect(model.requests).toHaveLength(0);

    rt.nstack.state.members = [OWNER_PK, BOT_PK];
    rt.nstack.state.instructions = [];
    const second = await createOwnerMentionMessage(rt.owner.ownerRing, `Late revoke ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, second);
    revokeOnModelCall = () => { rt.nstack.state.members = [BOT_PK]; };
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(model.requests.length).toBeGreaterThan(0);
    expect(rt.store.getInstructionOutcome(WS_ID, second.instructionUuid)).toBe("authority_lost");
    expect(rt.nstack.state.writes).toHaveLength(0);
  }, 60_000);

  test("an unavailable restricted executor refuses before any claim, model call or write", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-runtime-ready-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const model = startModelDouble();
    const rt = await buildRuntime({ modelUrl: model.url, dataDir });
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Unready ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, message);
    const unready = new WorkspaceE1SubscriptionRuntime({
      expectations: rt.expectations, store: rt.store, custody: rt.broker.workspaceE1Custody,
      withBotSecretKey: async (_s, fn) => await fn(new Uint8Array(BOT_SK)),
      createModelRunner: () => { throw new Error("must not build a runner"); },
      executorReady: () => false,
    });
    expect(await unready.poll(rt.record, rt.towerContext)).toEqual({ status: "refused", reason: "e1_executor_unavailable" });
    expect(rt.store.getClaim(WS_ID, message.instructionUuid)).toBeNull();
    expect(model.requests).toHaveLength(0);
    expect(rt.nstack.state.writes).toHaveLength(0);
  }, 30_000);

  test("route identity: executor sessions are unreachable without their own capability and limited to typed reads", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-runtime-gate-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const model = startModelDouble();
    const rt = await buildRuntime({ modelUrl: model.url, dataDir });
    const executorId = "e1-exec-probe";
    rt.executors.register({ id: executorId, npub: OWNER_NPUB, status: "running", agent: "pi", metadata: { sessionClass: "flightdeck_e1_executor", flightdeckWorkspaceId: WS_ID, agentChatBotNpub: BOT_NPUB, flightdeckAgentNpub: BOT_NPUB, flightdeckTowerServiceNpub: OWNER_NPUB, flightdeckSubscriptionId: "sub-e1", flightdeckChannelId: CHAN_ID } } as any,
      { sessionId: executorId, workspaceId: WS_ID, instructionWorkspaceRecord: "r", state: "running", startedAt: new Date().toISOString() });
    const token = rt.broker.issueSessionCapability({ sessionId: executorId, ownerNpub: OWNER_NPUB, botNpub: BOT_NPUB, workspaceId: WS_ID, policy: { mode: "none", operations: ["identity.read"] } as any }).token;
    const call = async (path: string, body: Record<string, unknown>, bearer?: string) => {
      const res = await fetch(`${rt.autopilotUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}`, "x-wingman-capability-nonce": crypto.randomUUID().replaceAll("-", "") } : {}) }, body: JSON.stringify(body) });
      return { status: res.status, code: ((await res.json().catch(() => ({}))) as any).code };
    };
    expect(await call("/api/mcp/wingman/flightdeck", { sessionId: executorId, action: "thread_read" })).toMatchObject({ status: 403, code: "encrypted_executor_identity_required" });
    expect(await call("/api/mcp/wingman/memory/search", { sessionId: executorId, query: "x" })).toMatchObject({ status: 403 });
    expect(await call("/api/mcp/wingman/logs", { sessionId: "someone-else", id: executorId })).toMatchObject({ status: 403, code: "encrypted_executor_identity_required" });
    expect(await call("/api/mcp/wingman/memory/search", { sessionId: executorId, query: "x" }, token)).toMatchObject({ status: 403, code: "encrypted_tool_policy_denied" });
    expect(await call("/api/mcp/wingman/flightdeck", { sessionId: "other-session", action: "thread_read" }, token)).toMatchObject({ status: 403, code: "mcp_session_mismatch" });
    expect(await call("/api/mcp/wingman/flightdeck", { sessionId: executorId, action: "chat_reply", body: "x" }, token)).toMatchObject({ status: 409, code: "unsupported_crypto_capability" });
    expect(await call("/api/mcp/capabilities/workspace-encryption/lock", { sessionId: executorId }, token)).toMatchObject({ status: 403, code: "workspace_e1_control_plane_only" });
    expect(rt.expectations.isEncryptedExpected(WS_ID)).toBe(true);
  }, 30_000);
});

const stubRunner = (reply = "STUB-REPLY"): WorkspaceE1ModelRunner => ({ runInference: async () => ({ replyBody: reply }) });

describe.skipIf(!pinnedPiAvailable())("first_request_required: a gateway-recorded read plus Pi turn evidence admits an encrypted reply", () => {
  const PREFIX = "Pong. How can I assist you today? PARTIAL-PREFIX-kappa";

  async function run(script: Array<SseChunk[]>, setup?: (rt: Awaited<ReturnType<typeof buildRuntime>>, message: any) => Promise<void>) {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-runtime-required-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const model = startScriptedModelDouble(script);
    const rt = await buildRuntime({ modelUrl: model.url, dataDir, toolPolicy: E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED });
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `What time is it? ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, message);
    await setup?.(rt, message);
    const result = await rt.runtime.poll(rt.record, rt.towerContext);
    return { model, rt, message, result };
  }

  function expectRefused(r: Awaited<ReturnType<typeof run>>) {
    expect(r.result).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect(r.model.requests[0].tool_choice).toBe("required");
    expect(r.rt.nstack.state.writes).toHaveLength(0);
    expect(r.rt.store.getInstructionOutcome(WS_ID, r.message.instructionUuid)).toBe("invalid");
    expect(r.rt.executors.listStatus()).toEqual([]);
  }

  test("control: a completed read then the answer is encrypted and posted once", async () => {
    const r = await run([toolCallChunks("tool_calls"), textChunks(REPLY, "stop")]);
    expect(r.result).toEqual({ status: "encrypted", dispatched: 1, skipped: 0 });
    expect(r.model.requests[0]).toMatchObject({ tool_choice: "required", temperature: 0 });
    expect(r.model.requests[1].tool_choice).toBeUndefined();
    expect(r.rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 200 })]);
    expect(r.rt.nstack.state.writes).toHaveLength(1);
    const write = JSON.parse(r.rt.nstack.state.writes[0]!.bodyText);
    const manifest = verifyWriteManifestEvent(write.e1.m_event);
    const decrypted = await r.rt.owner.ownerRing.decryptForWorkspace({
      workspace_uuid: WS_ID, epoch: manifest.header.epoch, containerBytes: decodeBase64Url(write.e1.container_b64url, { fieldName: "c" }),
      expectedContentDigest: manifest.content_digest, expectedContext: { ...manifest.header } as any,
    });
    expect(decodeMessagePayload(decrypted.plaintext).body).toBe(REPLY);
  }, 60_000);

  test("a completed read then a final answer cut by length posts nothing (the gateway proof alone would admit it)", async () => {
    const r = await run([toolCallChunks("tool_calls"), textChunks(PREFIX, "length")]);
    expectRefused(r);
    expect(r.model.requests).toHaveLength(2);
    expect(r.rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 200 })]);
  }, 60_000);

  test("a completed read then a provider error after partial text posts nothing", async () => {
    const r = await run([toolCallChunks("tool_calls"), textChunks(PREFIX, "content_filter")]);
    expectRefused(r);
    expect(r.rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 200 })]);
  }, 60_000);

  test("text before the tool call is bound by the evidence MAC and posted with the answer (ACP text equals Pi text)", async () => {
    const PREAMBLE = "Let me read the thread first. ";
    const r = await run([[
      { ...CHUNK_BASE, choices: [{ index: 0, delta: { role: "assistant", content: PREAMBLE }, finish_reason: null }] },
      ...toolCallChunks("tool_calls"),
    ], textChunks(REPLY, "stop")]);
    expect(r.rt.nstack.state.writes).toHaveLength(1);
    const write = JSON.parse(r.rt.nstack.state.writes[0]!.bodyText);
    const manifest = verifyWriteManifestEvent(write.e1.m_event);
    const decrypted = await r.rt.owner.ownerRing.decryptForWorkspace({
      workspace_uuid: WS_ID, epoch: manifest.header.epoch, containerBytes: decodeBase64Url(write.e1.container_b64url, { fieldName: "c" }),
      expectedContentDigest: manifest.content_digest, expectedContext: { ...manifest.header } as any,
    });
    expect(decodeMessagePayload(decrypted.plaintext).body).toBe(`${PREAMBLE}${REPLY}`);
  }, 60_000);

  test("finish_reason length with a text prefix and zero tool calls posts nothing", async () => {
    const r = await run([textChunks(PREFIX, "length")]);
    expectRefused(r);
    expect(r.model.requests).toHaveLength(1);
    expect(r.rt.toolAudits).toEqual([]);
  }, 60_000);

  test("a provider error after partial text posts nothing", async () => {
    const r = await run([textChunks(PREFIX, "content_filter")]);
    expectRefused(r);
    expect(r.rt.toolAudits).toEqual([]);
  }, 60_000);

  test("a text-only normal stop (tool choice ignored) posts nothing", async () => {
    const r = await run([textChunks(PREFIX, "stop")]);
    expectRefused(r);
    expect(r.model.requests).toHaveLength(1);
    expect(r.rt.toolAudits).toEqual([]);
  }, 60_000);

  test("a tool call truncated by length is never executed and the following answer posts nothing", async () => {
    const r = await run([toolCallChunks("length"), textChunks(PREFIX, "stop")]);
    expectRefused(r);
    expect(r.model.requests).toHaveLength(2);
    expect(r.rt.toolAudits).toEqual([]);
  }, 60_000);

  test("a read the gateway refused (non-2xx) does not count; the answer posts nothing", async () => {
    const r = await run([toolCallChunks("tool_calls"), textChunks(PREFIX, "stop")], async (rt, message) => {
      // A validly signed row from another thread makes the bound thread_read fail closed (422).
      const other = await createOwnerMentionMessage(rt.owner.ownerRing, "Elsewhere", rt.nowSeconds, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
      rt.nstack.state.messages.push({ id: other.recordUuid, workspace_id: WS_ID, channel_id: message.enc.header.channel_uuid, thread_id: null,
        metadata: { e1: { v: 1, family: "message", m_event: other.mEvent, container_b64url: other.containerB64 } } });
    });
    expectRefused(r);
    expect(r.rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 422 })]);
  }, 60_000);
});

/** A validly signed owner message in the channel that is not an instruction (e.g. the planted fact reply). */
function pushOwnerRow(state: any, message: Awaited<ReturnType<typeof createOwnerMentionMessage>>, threadId: string | null = null) {
  state.messages.push({ id: message.recordUuid, workspace_id: WS_ID, channel_id: CHAN_ID, thread_id: threadId,
    metadata: { e1: { v: 1, family: "message", m_event: message.mEvent, container_b64url: message.containerB64 } } });
}

async function decryptOnlyWrite(rt: Awaited<ReturnType<typeof buildRuntime>>) {
  expect(rt.nstack.state.writes).toHaveLength(1);
  const write = JSON.parse(rt.nstack.state.writes[0]!.bodyText);
  const manifest = verifyWriteManifestEvent(write.e1.m_event);
  expect(manifest.author_pubkey).toBe(BOT_PK);
  const decrypted = await rt.owner.ownerRing.decryptForWorkspace({
    workspace_uuid: WS_ID, epoch: manifest.header.epoch, containerBytes: decodeBase64Url(write.e1.container_b64url, { fieldName: "c" }),
    expectedContentDigest: manifest.content_digest, expectedContext: { ...manifest.header } as any,
  });
  return { write, manifest, reply: decodeMessagePayload(decrypted.plaintext) };
}

/** Each captured executor capability must be dead after the turn (the typed route refuses it). */
async function expectCapabilitiesRevoked(rt: Awaited<ReturnType<typeof buildRuntime>>, tokens: string[]) {
  expect(tokens.length).toBeGreaterThan(0);
  for (const token of tokens) {
    const res = await fetch(`${rt.autopilotUrl}/api/mcp/wingman/flightdeck`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-wingman-capability-nonce": crypto.randomUUID().replaceAll("-", "") },
      body: JSON.stringify({ action: "thread_read", sessionId: "e1-exec-any", limit: 1 }),
    });
    expect(res.ok).toBe(false);
  }
  expect(rt.executors.listStatus()).toEqual([]);
}

describe(`deterministic reasoner ${E1_REASONER_DETERMINISTIC} (scripted, no model) on the real executor wiring`, () => {
  const FACT = "Remember this code word: enciso botFact 5a1e9c0d7b3f4e21a6c8d0f2";

  async function setup(extra: Partial<BuildOptions> = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-deterministic-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const capturedTokens: string[] = [];
    // No model server exists in these tests: any model call would fail.
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, reasoner: "deterministic", capturedTokens, ...extra });
    return { rt, capturedTokens, dataDir };
  }

  test("reads the thread through the real typed route and posts the planted fact (instruction excluded); idempotent", async () => {
    const { rt, capturedTokens, dataDir } = await setup();
    const fact = await createOwnerMentionMessage(rt.owner.ownerRing, FACT, rt.nowSeconds);
    pushOwnerRow(rt.nstack.state, fact);
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `What is the code word? ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);

    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toEqual({ status: "encrypted", dispatched: 1, skipped: 0 });
    const { write, manifest, reply } = await decryptOnlyWrite(rt);
    expect(reply.body).toBe(`[${E1_REASONER_DETERMINISTIC}] Quoted from this thread (scripted, no model):\n${FACT}`);
    expect(reply.body).not.toContain(CANARY);
    expect(reply.mentions).toEqual([]);
    expect(manifest.notify_pubkeys).toEqual([]);
    expect(write.e1.i_event).toBeUndefined();
    expect(rt.nstack.state.writes[0]!.bodyText).not.toContain("5a1e9c0d7b3f4e21a6c8d0f2");
    // Genuine gateway evidence: one thread_read, 200, digest over the signed M ids it returned.
    expect(rt.toolAudits).toEqual([{
      sessionId: expect.stringMatching(/^e1-exec-/), execution_id: rt.store.getClaim(WS_ID, question.instructionUuid)!.execution_id,
      instruction_uuid: question.instructionUuid, action: "thread_read", status: 200, record_count: 2,
      records_digest: digestRecordEventIds([fact.mEvent.id, question.mEvent.id]),
    }]);
    await expectCapabilitiesRevoked(rt, capturedTokens);
    // Idempotent: a second poll neither re-reads nor re-writes.
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toEqual({ status: "encrypted", dispatched: 0, skipped: 1 });
    expect(rt.nstack.state.writes).toHaveLength(1);
    expect(rt.toolAudits).toHaveLength(1);
    const bytes = scanDir(dataDir);
    expect(bytes).not.toContain(CANARY);
    expect(bytes).not.toContain("5a1e9c0d7b3f4e21a6c8d0f2");
  }, 30_000);

  test("no quotable fact (only the instruction) is invalid with no write", async () => {
    const { rt, capturedTokens } = await setup();
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Anything? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.store.getInstructionOutcome(WS_ID, question.instructionUuid)).toBe("invalid");
    expect(rt.nstack.state.writes).toHaveLength(0);
    expect(rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 200, record_count: 1 })]);
    await expectCapabilitiesRevoked(rt, capturedTokens);
  }, 30_000);

  test("a quote over 4 KiB is invalid (never truncated)", async () => {
    const { rt, capturedTokens } = await setup();
    pushOwnerRow(rt.nstack.state, await createOwnerMentionMessage(rt.owner.ownerRing, "x".repeat(4097), rt.nowSeconds));
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Long? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.store.getInstructionOutcome(WS_ID, question.instructionUuid)).toBe("invalid");
    expect(rt.nstack.state.writes).toHaveLength(0);
    await expectCapabilitiesRevoked(rt, capturedTokens);
  }, 30_000);

  test("the gateway refusing the read (injected other-thread row, 422) is invalid with no write", async () => {
    const { rt, capturedTokens } = await setup();
    pushOwnerRow(rt.nstack.state, await createOwnerMentionMessage(rt.owner.ownerRing, FACT, rt.nowSeconds));
    const other = await createOwnerMentionMessage(rt.owner.ownerRing, "Elsewhere", rt.nowSeconds, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
    pushOwnerRow(rt.nstack.state, other);
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Code? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.store.getInstructionOutcome(WS_ID, question.instructionUuid)).toBe("invalid");
    expect(rt.nstack.state.writes).toHaveLength(0);
    expect(rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 422, record_count: 0, records_digest: null })]);
    await expectCapabilitiesRevoked(rt, capturedTokens);
  }, 30_000);

  test("a tampered row (signed M with another message's container) fails the read; no write", async () => {
    const { rt, capturedTokens } = await setup();
    const fact = await createOwnerMentionMessage(rt.owner.ownerRing, FACT, rt.nowSeconds);
    const decoy = await createOwnerMentionMessage(rt.owner.ownerRing, "Decoy", rt.nowSeconds);
    rt.nstack.state.messages.push({ id: fact.recordUuid, workspace_id: WS_ID, channel_id: CHAN_ID, thread_id: null,
      metadata: { e1: { v: 1, family: "message", m_event: fact.mEvent, container_b64url: decoy.containerB64 } } });
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Code? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.nstack.state.writes).toHaveLength(0);
    expect(rt.store.getInstructionOutcome(WS_ID, question.instructionUuid)).toBe("invalid");
    expect(rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", record_count: 0, records_digest: null })]);
    expect(rt.toolAudits[0]!.status).not.toBe(200);
    await expectCapabilitiesRevoked(rt, capturedTokens);
  }, 30_000);

  test("a skipped tool (a 200 that never passed the gateway) is invalid: only the gateway's own record admits a reply", async () => {
    const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true, encrypted: true, messages: [{ id: "x", author_pubkey: OWNER_PK, body: FACT }] }) });
    cleanups.push(() => fake.stop(true));
    let rtRef: Awaited<ReturnType<typeof buildRuntime>> | null = null;
    const tokens: string[] = [];
    const { rt } = await setup({
      runnerFactory: () => new DeterministicE1ModelRunner({
        registry: rtRef!.executors, subscription: rtRef!.record, wingmanUrl: `http://127.0.0.1:${fake.port}`, timeoutMs: 5_000,
        issueCapability: (request) => { const issued = rtRef!.broker.issueSessionCapability(request); tokens.push(issued.token); return issued; },
        revokeCapability: (sessionId) => { rtRef!.broker.revokeSession(sessionId); },
      }),
    });
    rtRef = rt;
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Code? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.store.getInstructionOutcome(WS_ID, question.instructionUuid)).toBe("invalid");
    expect(rt.nstack.state.writes).toHaveLength(0);
    expect(rt.toolAudits).toEqual([]);
    await expectCapabilitiesRevoked(rt, tokens);
  }, 30_000);

  test("authority revoked before inference, or between the read and the reply effect, yields no write", async () => {
    let revokeAfterRead = false;
    const holder: { rt?: Rt } = {};
    const { rt, capturedTokens } = await setup({ onToolAudit: () => { if (revokeAfterRead) holder.rt!.nstack.state.members = [BOT_PK]; } });
    holder.rt = rt;
    pushOwnerRow(rt.nstack.state, await createOwnerMentionMessage(rt.owner.ownerRing, FACT, rt.nowSeconds));
    const first = await createOwnerMentionMessage(rt.owner.ownerRing, `Revoked @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, first);
    rt.nstack.state.members = [BOT_PK];
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.store.getInstructionOutcome(WS_ID, first.instructionUuid)).toBe("authority_lost");
    expect(rt.toolAudits).toEqual([]);

    rt.nstack.state.members = [OWNER_PK, BOT_PK];
    rt.nstack.state.instructions = [];
    const second = await createOwnerMentionMessage(rt.owner.ownerRing, `Late revoke @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, second);
    revokeAfterRead = true;
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 200 })]);
    expect(rt.store.getInstructionOutcome(WS_ID, second.instructionUuid)).toBe("authority_lost");
    expect(rt.nstack.state.writes).toHaveLength(0);
    await expectCapabilitiesRevoked(rt, capturedTokens);
  }, 30_000);

  test("a policy change after admission (fence: paused) yields no read and no write", async () => {
    const { rt } = await setup();
    pushOwnerRow(rt.nstack.state, await createOwnerMentionMessage(rt.owner.ownerRing, FACT, rt.nowSeconds));
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Code? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);
    await fencePolicy(rt);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.nstack.state.writes).toHaveLength(0);
    expect(rt.toolAudits).toEqual([]);
    expect(rt.store.getClaim(WS_ID, question.instructionUuid)?.state).not.toBe("completed");
  }, 30_000);

  test("hold after the real claim: no read or write while held, same-subscription polls refused in flight; release gives one reply", async () => {
    const holdDir = mkdtempSync(join(tmpdir(), "e1-det-holddir-"));
    chmodSync(holdDir, 0o700);
    cleanups.push(() => rmSync(holdDir, { recursive: true, force: true }));
    const holdPath = join(holdDir, E1_DETERMINISTIC_HOLD_FILE);
    writeFileSync(holdPath, "", { mode: 0o600 });
    chmodSync(holdPath, 0o600);
    const { rt } = await setup({ holdPath });
    pushOwnerRow(rt.nstack.state, await createOwnerMentionMessage(rt.owner.ownerRing, FACT, rt.nowSeconds));
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Code? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);

    const held = rt.runtime.poll(rt.record, rt.towerContext);
    const deadline = Date.now() + 10_000;
    while (!rt.store.getClaim(WS_ID, question.instructionUuid) && Date.now() < deadline) await Bun.sleep(20);
    const claim = rt.store.getClaim(WS_ID, question.instructionUuid)!;
    expect(claim).toMatchObject({ state: "claimed", lease_generation: 1 });
    await Bun.sleep(200);
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toEqual({ status: "refused", reason: "e1_poll_in_flight" });
    expect(rt.toolAudits).toEqual([]);
    expect(rt.nstack.state.writes).toHaveLength(0);
    expect(rt.executors.listStatus()).toEqual([]);
    expect(rt.store.getClaim(WS_ID, question.instructionUuid)).toMatchObject({ state: "claimed", lease_generation: 1, execution_id: claim.execution_id });

    rmSync(holdPath);
    expect(await held).toEqual({ status: "encrypted", dispatched: 1, skipped: 0 });
    expect(rt.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 200, execution_id: claim.execution_id })]);
    expect((await decryptOnlyWrite(rt)).reply.body).toContain(FACT);
    expect(rt.store.getClaim(WS_ID, question.instructionUuid)).toMatchObject({ state: "completed", execution_id: claim.execution_id, lease_generation: 1 });
  }, 30_000);

  test("crash after the claim (exact persisted state) then restart: SAME execution_id, higher lease, exactly one read and one reply", async () => {
    const { rt, dataDir } = await setup();
    const fact = await createOwnerMentionMessage(rt.owner.ownerRing, FACT, rt.nowSeconds);
    pushOwnerRow(rt.nstack.state, fact);
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Code? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);
    // The state a process killed after the dispatcher's claim leaves behind: claimed, lease 1, persisted runtime id, no effects.
    const signed = parseInstructionEvent(question.iEvent);
    const seeded = rt.store.claimExecution({
      workspace_uuid: WS_ID, instruction_uuid: question.instructionUuid, operation_uuid: signed.operation_uuid,
      instruction_event_id: question.iEvent.id, runtime_id: rt.store.getOrCreateRuntimeId(),
      now_seconds: rt.nowSeconds, expires_seconds: Number(signed.expires_seconds),
    });
    expect(seeded.disposition).toBe("claimed");
    const executionId = rt.store.getClaim(WS_ID, question.instructionUuid)!.execution_id;

    const restarted = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, reasoner: "deterministic", owner: rt.owner });
    pushOwnerRow(restarted.nstack.state, fact);
    admitOwnerMessage(restarted.nstack.state, question);
    restarted.nstack.state.policyEventId = rt.nstack.state.policyEventId;
    expect(await restarted.runtime.poll(restarted.record, restarted.towerContext)).toEqual({ status: "encrypted", dispatched: 1, skipped: 0 });
    expect(restarted.store.getClaim(WS_ID, question.instructionUuid)).toMatchObject({ state: "completed", execution_id: executionId, lease_generation: 2 });
    expect(restarted.toolAudits).toEqual([expect.objectContaining({ action: "thread_read", status: 200, execution_id: executionId })]);
    expect((await decryptOnlyWrite(restarted)).reply.body).toContain(FACT);
    expect(await restarted.runtime.poll(restarted.record, restarted.towerContext)).toEqual({ status: "encrypted", dispatched: 0, skipped: 1 });
    expect(restarted.nstack.state.writes).toHaveLength(1);
  }, 30_000);

  test("restart after completion: a fresh runtime over the same durable store never re-runs or re-writes", async () => {
    const { rt, dataDir } = await setup();
    pushOwnerRow(rt.nstack.state, await createOwnerMentionMessage(rt.owner.ownerRing, FACT, rt.nowSeconds));
    const question = await createOwnerMentionMessage(rt.owner.ownerRing, `Code? @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, question);
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ dispatched: 1 });
    const restarted = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, reasoner: "deterministic", owner: rt.owner });
    admitOwnerMessage(restarted.nstack.state, question);
    restarted.nstack.state.policyEventId = rt.nstack.state.policyEventId;
    expect(await restarted.runtime.poll(restarted.record, restarted.towerContext)).toEqual({ status: "encrypted", dispatched: 0, skipped: 1 });
    expect(restarted.nstack.state.writes).toHaveLength(0);
    expect(restarted.toolAudits).toEqual([]);
    expect(restarted.store.getClaim(WS_ID, question.instructionUuid)?.state).toBe("completed");
  }, 30_000);
});

describe("E1 runtime repairs (7ea re-review)", () => {
  test("B1: a native session bound to the encrypted workspace is refused for every action before any decrypt or write", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-b1-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const native = new Map<string, any>();
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, nativeSessions: native, runnerFactory: () => stubRunner() });
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Native ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, message);
    native.set("codex-1", { id: "codex-1", npub: OWNER_NPUB, status: "running", agent: "codex", metadata: {
      AGENT: true, agentChatBotNpub: BOT_NPUB, flightdeckAgentNpub: BOT_NPUB, flightdeckTowerServiceNpub: OWNER_NPUB,
      flightdeckSubscriptionId: "sub-e1", flightdeckWorkspaceId: WS_ID, flightdeckChannelId: CHAN_ID,
    } });
    const token = rt.broker.issueSessionCapability({ sessionId: "codex-1", ownerNpub: OWNER_NPUB, botNpub: BOT_NPUB, workspaceId: WS_ID, policy: { mode: "none", operations: ["identity.read"] } as any }).token;
    const before = rt.nstack.state.requests.length;
    for (const action of ["thread_read", "chat_reply", "task_create", "task_get", "task_state", "doc_create", "doc_get", "doc_update"]) {
      const res = await fetch(`${rt.autopilotUrl}/api/mcp/wingman/flightdeck`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-wingman-capability-nonce": crypto.randomUUID().replaceAll("-", "") },
        body: JSON.stringify({ sessionId: "codex-1", action, body: "x", title: "x" }),
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).code).toBe("unsupported_crypto_capability");
    }
    expect(rt.nstack.state.requests.slice(before).filter((r) => r.path.includes("/messages") || r.path.includes("/revisions"))).toEqual([]);
    expect(rt.nstack.state.writes).toHaveLength(0);
  }, 30_000);

  test("pagination: budget stop mid-page never skips; continuation resumes, then resets after a full sweep", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-page-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, runnerFactory: () => stubRunner() });
    rt.nstack.state.pageLimit = 3; // page 1 = items 0-2 (settled), page 2 = items 3-4 (both unsettled)
    const messages = [];
    for (let i = 0; i < 5; i += 1) {
      const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Item ${i} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
      admitOwnerMessage(rt.nstack.state, message);
      messages.push(message);
    }
    // Items 0-2 are already settled; items 3 and 4 share page 2, so the budget stops mid-page.
    for (const message of messages.slice(0, 3)) rt.store.recordInstructionOutcome(WS_ID, message.instructionUuid, "failed");
    const instructionCursors = () => rt.nstack.state.requests.filter((r) => r.path.endsWith("/encryption/instructions")).map((r) => r.cursor ?? null);

    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect(rt.store.getClaim(WS_ID, messages[3]!.instructionUuid)?.state).toBe("completed");
    const firstPollCursors = instructionCursors();
    const page2Cursor = firstPollCursors[1]!;
    expect(page2Cursor).not.toBeNull();

    // Next poll resumes at page 2's request cursor (re-reading item 3 as settled) and executes item 4.
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect(instructionCursors()[firstPollCursors.length]).toBe(page2Cursor);
    expect(rt.store.getClaim(WS_ID, messages[4]!.instructionUuid)?.state).toBe("completed");

    // After a full sweep the following poll starts again from the beginning.
    const count = instructionCursors().length;
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "encrypted", dispatched: 0 });
    expect(instructionCursors()[count]).toBeNull();
    expect(rt.nstack.state.writes).toHaveLength(2);
  }, 30_000);

  test("expired instructions are settled client-side with no hydrate, decrypt or claim", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-expired-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    let runs = 0;
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, runnerFactory: () => ({ runInference: async () => { runs += 1; return { replyBody: "x" }; } }) });
    const old = await createOwnerMentionMessage(rt.owner.ownerRing, `Old @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds - 4_000);
    admitOwnerMessage(rt.nstack.state, old);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.store.getInstructionOutcome(WS_ID, old.instructionUuid)).toBe("expired");
    expect(rt.store.getClaim(WS_ID, old.instructionUuid)).toBeNull();
    expect(rt.nstack.state.requests.some((r) => r.path.includes("/revisions/"))).toBe(false);
    expect(runs).toBe(0);
  }, 30_000);

  test("M1/L4: unknown E1 status holds legacy dispatch with bounded probe backoff; positive capability absence is standard", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-m1-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, installGrant: false, runnerFactory: () => stubRunner() });
    const record = { ...rt.record, subscriptionId: "sub-standard", workspaceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" };
    expect(rt.runtime.legacyGate(record)).toBe("hold");
    rt.nstack.state.capabilities = null;
    expect(await rt.runtime.poll(record, rt.towerContext)).toEqual({ status: "refused", reason: "e1_capability_unknown" });
    expect(rt.runtime.legacyGate(record)).toBe("hold");
    const probes = rt.nstack.state.requests.filter((r) => r.path.endsWith("/service")).length;
    expect(await rt.runtime.poll(record, rt.towerContext)).toEqual({ status: "refused", reason: "e1_probe_backoff" });
    expect(rt.nstack.state.requests.filter((r) => r.path.endsWith("/service")).length).toBe(probes);
    rt.nstack.state.capabilities = ["flightdeck_pg_v1"];
    rt.runtime.resetProbe(record.subscriptionId);
    expect(await rt.runtime.poll(record, rt.towerContext)).toEqual({ status: "standard" });
    expect(rt.runtime.legacyGate(record)).toBe("deliver");
  }, 30_000);

  test("L1: generic failures are bounded and terminal; definitive NStack rejection is terminal at once", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-l1-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    let runs = 0;
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, runnerFactory: () => ({ runInference: async () => { runs += 1; throw new Error("model crashed"); } }) });
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Flaky @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, message);
    for (let i = 0; i < 5; i += 1) await rt.runtime.poll(rt.record, rt.towerContext);
    expect(runs).toBe(3);
    expect(rt.store.getInstructionOutcome(WS_ID, message.instructionUuid)).toBe("failed");
  }, 30_000);

  test("G3: protected custody survives restart, is floored at verified pins, and wipes on tamper", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-g3-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const stateDir = join(dataDir, "workspace-e1-state");
    const first = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, protectedStateDir: stateDir, runnerFactory: () => stubRunner() });
    expect(first.broker.workspaceE1Custody.listProtectedState()).toEqual([{ botPubkeyHex: BOT_PK, workspaceUuid: WS_ID }]);

    // Restart: fresh broker/custody over the same durable dirs; boot restore brings custody back.
    const restarted = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, protectedStateDir: stateDir, installGrant: false, owner: first.owner, runnerFactory: () => stubRunner("RESTORED-REPLY") });
    expect(restarted.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).lock_state).not.toBe("unlocked");
    expect(await restarted.controlPlane.restoreAllPersisted()).toEqual([{ botPubkeyHex: BOT_PK, workspaceUuid: WS_ID, ok: true }]);
    const message = await createOwnerMentionMessage(first.owner.ownerRing, `After restart ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, restarted.nowSeconds);
    admitOwnerMessage(restarted.nstack.state, message);
    restarted.nstack.state.policyEventId = first.owner.init.policyEvent.id;
    expect(await restarted.runtime.poll(restarted.record, restarted.towerContext)).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect(restarted.nstack.state.writes).toHaveLength(1);

    // A verified floor above the persisted state refuses restore (rollback) and leaves custody wiped.
    restarted.expectations.markVerified({ workspace_uuid: WS_ID, mode: "encrypted_active", policy_generation: 5, policy_event_id: null, active_epoch: 1 });
    const third = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, protectedStateDir: stateDir, installGrant: false, owner: first.owner, runnerFactory: () => stubRunner() });
    const rolledBack = await third.controlPlane.restoreAllPersisted();
    expect(rolledBack[0]?.ok).toBe(false);
    expect(third.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual([]);

    // Tampered blob is refused and wipes.
    const blobPath = join(stateDir, `${BOT_PK}.${WS_ID}.e1state`);
    const blob = readFileSync(blobPath, "utf8");
    require("node:fs").writeFileSync(blobPath, blob.slice(0, -6) + (blob.endsWith("A") ? "BBBBBB" : "AAAAAA"));
    const fourth = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir: mkdtempSync(join(tmpdir(), "e1-g3b-")), protectedStateDir: stateDir, installGrant: false, owner: first.owner, runnerFactory: () => stubRunner() });
    expect((await fourth.controlPlane.restoreAllPersisted())[0]?.ok).toBe(false);
    expect(fourth.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual([]);

    // Durable state holds no plaintext canary or bot key.
    const bytes = scanDir(stateDir);
    expect(bytes).not.toContain(CANARY);
    expect(bytes).not.toContain(bytesToHex(BOT_SK));
  }, 60_000);

  test("M4: E1 keys are refused while native agent sessions run on the host", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-m4-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, installGrant: false, isolatedHostRefusal: () => "e1_isolated_host_required", runnerFactory: () => stubRunner() });
    const url = new URL("http://127.0.0.1/api/workspace-encryption/control/install-grant");
    const res = await rt.controlPlane.handle(new Request(url.toString(), { method: "POST", body: JSON.stringify({ botNpub: BOT_NPUB, workspaceId: WS_ID, grantEvent: {} }) }), url, "POST", { ownerNpub: OWNER_NPUB, via: "owner" });
    expect(res?.status).toBe(409);
    expect(((await res!.json()) as any).code).toBe("e1_isolated_host_required");
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual([]);
  }, 30_000);
});

type Rt = Awaited<ReturnType<typeof buildRuntime>>;
/** Owner fences (same epoch, paused), NStack accepts it, and the owner commits. */
async function fencePolicy(rt: Rt) {
  const prepared = await rt.owner.ownerRing.prepareCompromiseFence({ workspace_uuid: WS_ID, issuerSecretKey: OWNER_SK, createdAt: rt.nowSeconds });
  await rt.owner.ownerRing.commitPreparedPolicyChange({ workspace_uuid: WS_ID, candidate_id: prepared.candidate_id, acceptedPolicyEventId: prepared.candidate_id });
  publishPolicyChange(rt.nstack.state, prepared);
  return prepared;
}
/** Owner rolls to a new epoch (resuming from a fence when `recovery`), granting `recipients`. */
async function rollPolicy(rt: Rt, recipients: string[] = [BOT_PK], recovery = true) {
  const prepared = await rt.owner.ownerRing.prepareEpochRotation({
    workspace_uuid: WS_ID, issuerSecretKey: OWNER_SK, recipientPubkeys: recipients, currentMemberPubkeys: [OWNER_PK, BOT_PK],
    membershipRevision: 1, compromiseRecovery: recovery, createdAt: rt.nowSeconds,
  });
  await rt.owner.ownerRing.commitPreparedPolicyChange({ workspace_uuid: WS_ID, candidate_id: prepared.candidate_id, acceptedPolicyEventId: prepared.candidate_id });
  publishPolicyChange(rt.nstack.state, prepared);
  return prepared;
}
const custodyOf = (rt: Rt) => rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID);

describe("E1 policy chain catch-up (ENC-12 finding 4)", () => {
  const seedChain = (rt: Rt) => {
    rt.nstack.state.epochs = [rt.owner.init.epochEvent];
    rt.nstack.state.policyEvent = rt.owner.init.policyEvent;
    rt.nstack.state.policies = [rt.owner.init.policyEvent];
  };
  const fence = fencePolicy;
  const roll = rollPolicy;
  const freshRuntime = async (opts: Partial<BuildOptions> = {}) => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-chain-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, runnerFactory: () => stubRunner(), ...opts });
    seedChain(rt);
    return { rt, dataDir };
  };

  test("a same-epoch fence is applied while paused (no dispatch); the rolled resume catches up and the reply names the head generation", async () => {
    const { rt } = await freshRuntime();
    await fence(rt);
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toEqual({ status: "refused", reason: "encrypted_paused" });
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 2, mode: "encrypted_paused", compromise_fence: "fenced", active_epoch: 1 });
    expect(rt.expectations.verifiedFloor(WS_ID)).toBe(2);
    expect(rt.nstack.state.writes).toEqual([]);

    await roll(rt);
    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Resumed ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    expect(message.enc.header.policy_generation).toBe("3");
    admitOwnerMessage(rt.nstack.state, message);
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 3, mode: "encrypted_active", active_epoch: 2 });
    expect(rt.expectations.verifiedFloor(WS_ID)).toBe(3);
    expect(rt.nstack.state.writes).toHaveLength(1);
    expect(JSON.parse(rt.nstack.state.writes[0]!.bodyText).expected_policy_generation).toBe(3);
    expect(rt.store.getInstructionOutcome(WS_ID, message.instructionUuid)).toBeNull();
  }, 30_000);

  test("a gapped, forged or rolled-back chain advances nothing past the last verified step", async () => {
    const { rt } = await freshRuntime();
    const fenced = await fence(rt);
    // Gap: the head moved to generation 2, but the chain omits it.
    rt.nstack.state.policies = [rt.owner.init.policyEvent];
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 1, mode: "encrypted_active" });
    // Forged: generation 2 with a broken signature.
    rt.nstack.state.policies = [rt.owner.init.policyEvent, { ...fenced.policyEvent, sig: "0".repeat(128) }];
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 1, mode: "encrypted_active" });
    expect(rt.expectations.verifiedFloor(WS_ID)).toBe(1);
    // The genuine step applies; a later report below it is a rollback and lowers nothing.
    rt.nstack.state.policies = [rt.owner.init.policyEvent, fenced.policyEvent];
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(custodyOf(rt).policy_generation).toBe(2);
    Object.assign(rt.nstack.state, { policyGeneration: 1, policyEventId: rt.owner.init.policyEvent.id, mode: "encrypted_active", policies: [rt.owner.init.policyEvent] });
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "refused" });
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 2, mode: "encrypted_paused" });
    expect(rt.expectations.verifiedFloor(WS_ID)).toBe(2);
    expect(rt.nstack.state.writes).toEqual([]);
  }, 30_000);

  test("caught-up custody survives restart at the head generation and refuses restore below it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-chain-restart-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const stateDir = join(dataDir, "workspace-e1-state");
    const { rt } = await freshRuntime({ dataDir, protectedStateDir: stateDir });
    await fence(rt);
    await roll(rt);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 3, active_epoch: 2 });
    const restarted = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, protectedStateDir: stateDir, installGrant: false, owner: rt.owner, runnerFactory: () => stubRunner() });
    expect(await restarted.controlPlane.restoreAllPersisted()).toEqual([{ botPubkeyHex: BOT_PK, workspaceUuid: WS_ID, ok: true }]);
    expect(custodyOf(restarted)).toMatchObject({ policy_generation: 3, mode: "encrypted_active", active_epoch: 2 });
    expect(restarted.expectations.verifiedFloor(WS_ID)).toBe(3);
  }, 30_000);
});

describe("E1 out-of-band invite acceptance (wm-e1-invite v1)", () => {
  const controlCall = async (rt: Awaited<ReturnType<typeof buildRuntime>>, op: string, body: Record<string, unknown>, via: "owner" | "delegated" = "delegated") => {
    const url = new URL(`http://127.0.0.1/api/workspace-encryption/control/${op}`);
    const res = (await rt.controlPlane.handle(new Request(url.toString(), { method: "POST", body: JSON.stringify({ botNpub: BOT_NPUB, ...body }) }), url, "POST", { ownerNpub: OWNER_NPUB, via }))!;
    return { status: res.status, body: (await res.json()) as any };
  };
  const tokenFor = (rt: Awaited<ReturnType<typeof buildRuntime>>, overrides: Partial<Record<"origin" | "workspace" | "keyCommitment", string>> = {}, anchorEvent = rt.owner.invite.anchorEvent, secret = rt.owner.invite.inviteSecret!) => {
    const anchor = verifyInviteAnchorEvent(anchorEvent);
    return Buffer.from(JSON.stringify([
      "wm-e1-invite", "1", overrides.origin ?? new URL(rt.nstack.url).origin, overrides.workspace ?? WS_ID, anchor.inviter_pubkey, anchorEvent.id,
      anchor.epoch_manifest_digest, overrides.keyCommitment ?? anchor.key_commitment, Buffer.from(secret).toString("base64url"),
    ])).toString("base64url");
  };
  const publish = (rt: Awaited<ReturnType<typeof buildRuntime>>, anchorEvent = rt.owner.invite.anchorEvent) => {
    rt.nstack.state.anchors.set(anchorEvent.id, anchorEvent);
    rt.nstack.state.epochs = [rt.owner.init.epochEvent];
    rt.nstack.state.policyEvent = rt.owner.init.policyEvent;
    rt.nstack.state.policies = [rt.owner.init.policyEvent];
  };
  const issueGrant = async (rt: Awaited<ReturnType<typeof buildRuntime>>) => {
    const granted = await rt.owner.ownerRing.issueInviteKeyGrants({
      workspace_uuid: WS_ID, inviterSecretKey: new Uint8Array(32).fill(0x11), anchorEvent: rt.owner.invite.anchorEvent,
      recipientProofEvent: rt.nstack.state.proofs[0]!, inviteSecret: rt.owner.invite.inviteSecret!,
    });
    rt.nstack.state.grants = [...granted.grantEvents];
  };
  const fresh = async (opts: Partial<BuildOptions> = {}) => {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-invite-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const rt = await buildRuntime({ modelUrl: "http://127.0.0.1:9", dataDir, installGrant: false, runnerFactory: () => stubRunner(), ...opts });
    return { rt, dataDir };
  };

  test("delegated accept persists the pin and exact RP before posting, wipes the secret, then self-installs the grant", async () => {
    const { rt, dataDir } = await fresh();
    publish(rt);
    const secretB64 = Buffer.from(rt.owner.invite.inviteSecret!).toString("base64url");
    const accepted = await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) });
    expect(accepted).toMatchObject({ status: 200, body: { state: "rp_accepted", workspace_uuid: WS_ID } });
    expect(rt.expectations.isEncryptedExpected(WS_ID)).toBe(true);
    expect(rt.nstack.state.proofs).toHaveLength(1);
    const row = rt.pendingInvites.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!;
    expect(row.state).toBe("rp_accepted");
    expect(row.rp_event.id).toBe(rt.nstack.state.proofs[0]!.id);
    // Replay of the same token posts nothing new.
    expect(await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) })).toMatchObject({ status: 409, body: { code: "invite_already_accepted" } });
    expect(rt.nstack.state.proofs).toHaveLength(1);

    await issueGrant(rt);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual(["1"]);
    expect(rt.pendingInvites.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!.state).toBe("installed");
    expect(rt.expectations.verifiedFloor(WS_ID)).toBe(1);
    expect(await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) })).toMatchObject({ status: 409, body: { code: "invite_already_installed" } });
    const bytes = scanDir(dataDir);
    expect(bytes).not.toContain(secretB64);
    expect(bytes).not.toContain(Buffer.from(rt.owner.invite.inviteSecret!).toString("hex"));
  }, 30_000);

  test("policy fenced after the invite: the bot installs at the anchor's policy and walks to the head", async () => {
    const { rt } = await fresh();
    publish(rt);
    expect(await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) })).toMatchObject({ status: 200, body: { state: "rp_accepted" } });
    await issueGrant(rt);
    await fencePolicy(rt);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 2, mode: "encrypted_paused", held_epochs: ["1"] });
    expect(rt.pendingInvites.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!.state).toBe("installed");
    expect(rt.expectations.verifiedFloor(WS_ID)).toBe(2);
    await rollPolicy(rt);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 3, mode: "encrypted_active", active_epoch: 2 });
  }, 30_000);

  test("policy rolled before the bot installs: it installs at the anchor's policy, then takes its roll grant to the head", async () => {
    const { rt } = await fresh();
    publish(rt);
    expect(await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) })).toMatchObject({ status: 200 });
    await issueGrant(rt);
    await rollPolicy(rt, [BOT_PK], false);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(custodyOf(rt)).toMatchObject({ policy_generation: 2, mode: "encrypted_active", active_epoch: 2 });
    expect(rt.pendingInvites.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!.state).toBe("installed");
  }, 30_000);

  test("an invite whose anchor policy is absent from the chain installs nothing", async () => {
    const { rt } = await fresh();
    publish(rt);
    expect(await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) })).toMatchObject({ status: 200 });
    await issueGrant(rt);
    await fencePolicy(rt);
    rt.nstack.state.policies = rt.nstack.state.policies.slice(1); // the head alone, without the anchored generation
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(custodyOf(rt).held_epochs).toEqual([]);
    expect(rt.pendingInvites.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!.state).toBe("rp_accepted");
  }, 30_000);

  test("refuses wrong origin, workspace, pin, recipient, non-member and host-off without posting any RP", async () => {
    const cases: Array<{ name: string; setup: (rt: Awaited<ReturnType<typeof buildRuntime>>) => Promise<string> | string; opts?: Partial<BuildOptions>; code: string }> = [
      { name: "origin", opts: { subscriptionOrigin: "https://other-tower.example" }, setup: (rt) => tokenFor(rt), code: "invite_origin_mismatch" },
      { name: "token origin", setup: (rt) => tokenFor(rt, { origin: "https://evil.example" }), code: "invite_origin_mismatch" },
      { name: "workspace", setup: (rt) => tokenFor(rt, { workspace: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }), code: "invite_subscription_not_found" },
      { name: "pin", setup: (rt) => tokenFor(rt, { keyCommitment: Buffer.alloc(32, 7).toString("base64url") }), code: "invite_pin_mismatch" },
      { name: "recipient", setup: async (rt) => {
        const other = rt.owner.ownerRing.createInviteAnchor({ workspace_uuid: WS_ID, inviterSecretKey: new Uint8Array(32).fill(0x11), anchor_mode: "known_recipient", binding_mode: "oob_secret_hmac", recipient_pubkey: OWNER_PK });
        publish(rt, other.anchorEvent);
        return tokenFor(rt, {}, other.anchorEvent, other.inviteSecret!);
      }, code: "invite_recipient_mismatch" },
      { name: "membership", setup: (rt) => { rt.nstack.state.members = [OWNER_PK]; return tokenFor(rt); }, code: "bot_not_workspace_member" },
      { name: "host off", opts: { isolatedHostRefusal: () => "e1_restricted_executor_host_mode_off" }, setup: (rt) => tokenFor(rt), code: "e1_restricted_executor_host_mode_off" },
    ];
    for (const testCase of cases) {
      const { rt } = await fresh(testCase.opts);
      publish(rt);
      const token = await testCase.setup(rt);
      const result = await controlCall(rt, "accept-invite", { inviteToken: token });
      expect({ name: testCase.name, code: result.body.code }).toEqual({ name: testCase.name, code: testCase.code });
      expect(rt.nstack.state.proofs).toHaveLength(0);
    }
  }, 60_000);

  test("persist failure means no RP is posted", async () => {
    const failing: WorkspaceE1PendingInvites = {
      insertPending: () => { throw new Error("disk full"); },
      get: () => null, hasAnchor: () => false, listActive: () => [], setState: () => {},
    };
    const { rt } = await fresh({ pendingInvites: failing });
    publish(rt);
    const result = await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) });
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(rt.nstack.state.proofs).toHaveLength(0);
    expect(rt.nstack.state.requests.some((r) => r.method === "POST" && r.path.endsWith("/recipient-proofs"))).toBe(false);
  }, 30_000);

  test("lost RP ack + restart reposts the identical RP, then installs the grant", async () => {
    const { rt, dataDir } = await fresh();
    publish(rt);
    rt.nstack.state.dropNextProofAck = true;
    expect(await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) })).toMatchObject({ status: 200, body: { state: "rp_pending" } });
    expect(rt.nstack.state.proofs).toHaveLength(1); // NStack committed it; the ack was lost

    // Restart: fresh store and runtime objects over the same durable database.
    const reopened = new WorkspaceE1PendingInviteStore(join(dataDir, "workspace-e1.db"));
    cleanups.push(() => reopened.close());
    const restartedRuntime = new WorkspaceE1SubscriptionRuntime({
      expectations: new WorkspaceE1ExpectationStore(join(dataDir, "workspace-e1.db")), store: rt.store, custody: rt.broker.workspaceE1Custody,
      pendingInvites: reopened, custodyInstallAllowed: () => true,
      withBotSecretKey: async (_s, fn) => await fn(new Uint8Array(BOT_SK)), createModelRunner: () => stubRunner(),
    });
    await restartedRuntime.poll(rt.record, rt.towerContext);
    const posts = rt.nstack.state.requests.filter((r) => r.method === "POST" && r.path.endsWith("/recipient-proofs"));
    expect(posts).toHaveLength(2);
    expect(rt.nstack.state.proofs).toHaveLength(1); // same signed RP replayed, never a second proof
    expect(reopened.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!.state).toBe("rp_accepted");

    await issueGrant(rt);
    await restartedRuntime.poll(rt.record, rt.towerContext);
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual(["1"]);
    expect(reopened.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!.state).toBe("installed");
  }, 30_000);

  test("a definitive refusal on repost is terminal and installs nothing", async () => {
    const { rt } = await fresh();
    publish(rt);
    rt.nstack.state.dropNextProofAck = true;
    await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) });
    await issueGrant(rt);
    rt.nstack.state.members = [OWNER_PK]; // bot removed before recovery
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect(rt.pendingInvites.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)).toMatchObject({ state: "rp_refused", refusal_code: "recipient_not_workspace_member" });
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual([]);
  }, 30_000);

  test("delegated raw install requires the stored pin; free-form trust and raw RP signing are owner-only", async () => {
    const { rt } = await fresh();
    publish(rt);
    expect(await controlCall(rt, "install-grant", { workspaceId: WS_ID, grantEvent: {} })).toMatchObject({ status: 409, body: { code: "invite_pin_required" } });
    expect(await controlCall(rt, "install-grant", { workspaceId: WS_ID, grantEvent: {}, trust: { kind: "invite" } })).toMatchObject({ status: 409, body: { code: "invite_pin_required" } });
    expect(await controlCall(rt, "sign-recipient-proof", { workspaceId: WS_ID, anchorEvent: rt.owner.invite.anchorEvent })).toMatchObject({ status: 403, body: { code: "owner_only" } });
    // Delegated install with the stored pin works once the invite is accepted; body trust is still refused.
    await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) });
    await issueGrant(rt);
    expect(await controlCall(rt, "install-grant", {
      workspaceId: WS_ID, grantEvent: rt.nstack.state.grants[0], epochEvents: [rt.owner.init.epochEvent], policyEvent: rt.owner.init.policyEvent,
      trust: { kind: "invite", pin: { inviter_pubkey: OWNER_PK, anchor_event_id: rt.owner.invite.anchorEvent.id }, anchorEvent: rt.owner.invite.anchorEvent, recipientProofEvent: rt.nstack.state.proofs[0] },
    })).toMatchObject({ status: 409, body: { code: "invite_pin_required" } });
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual([]);
    const installed = await controlCall(rt, "install-grant", {
      workspaceId: WS_ID, grantEvent: rt.nstack.state.grants[0], epochEvents: [rt.owner.init.epochEvent], policyEvent: rt.owner.init.policyEvent,
    });
    expect(installed.status).toBe(200);
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual(["1"]);
  }, 30_000);

  test("recovery is owner-bound and host-gated: wrong managedBy never reposts; host OFF after restart never installs", async () => {
    const { rt, dataDir } = await fresh();
    publish(rt);
    rt.nstack.state.dropNextProofAck = true;
    await controlCall(rt, "accept-invite", { inviteToken: tokenFor(rt) });
    const proofPosts = () => rt.nstack.state.requests.filter((r) => r.method === "POST" && r.path.endsWith("/recipient-proofs")).length;
    expect(proofPosts()).toBe(1);

    const reopened = new WorkspaceE1PendingInviteStore(join(dataDir, "workspace-e1.db"));
    cleanups.push(() => reopened.close());
    let installAllowed = false;
    const restartedRuntime = new WorkspaceE1SubscriptionRuntime({
      expectations: new WorkspaceE1ExpectationStore(join(dataDir, "workspace-e1.db")), store: rt.store, custody: rt.broker.workspaceE1Custody,
      pendingInvites: reopened, custodyInstallAllowed: () => installAllowed,
      withBotSecretKey: async (_s, fn) => await fn(new Uint8Array(BOT_SK)), createModelRunner: () => stubRunner(),
    });
    // L2: another owner's subscription for the same bot/workspace does not touch this owner's invite.
    await restartedRuntime.poll({ ...rt.record, subscriptionId: "sub-other", managedByNpub: "npub1someoneelse" }, rt.towerContext);
    expect(proofPosts()).toBe(1);
    expect(reopened.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!.state).toBe("rp_pending");

    // The accepting owner's subscription reposts; with the host gate OFF nothing is installed.
    await restartedRuntime.poll(rt.record, rt.towerContext);
    expect(proofPosts()).toBe(2);
    await issueGrant(rt);
    await restartedRuntime.poll(rt.record, rt.towerContext);
    expect(reopened.get(WS_ID, BOT_PK, rt.owner.invite.anchorEvent.id)!.state).toBe("rp_accepted");
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual([]);

    installAllowed = true;
    await restartedRuntime.poll(rt.record, rt.towerContext);
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual(["1"]);
  }, 30_000);

  test("pending invites without an owner are never written or recovered (L2)", () => {
    const store = new WorkspaceE1PendingInviteStore(":memory:");
    cleanups.push(() => store.close());
    const row = { workspace_uuid: WS_ID, bot_pubkey: BOT_PK, anchor_event_id: "a".repeat(64), inviter_pubkey: OWNER_PK,
      epoch_manifest_digest: "b".repeat(64), key_commitment: "c", anchor_event: {} as any, rp_event: {} as any };
    expect(() => store.insertPending({ ...row, owner_npub: "" })).toThrow();
    expect(store.insertPending({ ...row, owner_npub: OWNER_NPUB })).toBe(true);
    expect(store.listActive(WS_ID, BOT_PK, "")).toEqual([]);
    expect(store.listActive(WS_ID, BOT_PK, "npub1someoneelse")).toEqual([]);
    expect(store.listActive(WS_ID, BOT_PK, OWNER_NPUB)).toHaveLength(1);
  });

  test("restricted host refuses terminal, apps and pipelines routes", () => {
    for (const path of ["/api/terminal/ws", "/api/terminal/pin", "/api/apps", "/api/apps/app-1/actions", "/api/pipelines/run", `/api/owners/${OWNER_NPUB}/apps`, `/api/owners/${OWNER_NPUB}/pipelines/x`]) {
      expect(restrictedHostRouteRefusal(path, true)?.status).toBe(403);
      expect(restrictedHostRouteRefusal(path, false)).toBeNull();
    }
    expect(restrictedHostRouteRefusal("/api/sessions", true)).toBeNull();
    expect(restrictedHostRouteRefusal("/api/mcp/wingman/flightdeck", true)).toBeNull();
  });
});
