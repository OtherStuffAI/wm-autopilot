import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { databaseFile } from "../storage/database-path";
import { resolveE1PiBinaries } from "../agents/pi-e1/restricted-pi-runtime.ts";
import { verifyInviteAnchorEvent } from "../crypto/workspace-e1.ts";
import {
  BOT_NPUB, BOT_PK, BOT_SK, OWNER_NPUB, OWNER_PK, WS_ID,
  admitOwnerMessage, createOwnerMentionMessage, createOwnerWorkspace, startNStackDouble, startReplyModelDouble,
} from "./workspace-e1-runtime.test-helper";

/**
 * ENC-12 finding 1 through the production wiring: Agent Connect import creates a NEW strict-inbox
 * subscription; the subscription manager's inbox loop runs with the composed E1 runtime
 * (`createWorkspaceE1Runtime`, restricted host, real Tower transport and real pinned Pi executor)
 * against an NStack HTTP double that applies Tower's E1 route guard.
 *
 * Hermetic: importing the subscription manager constructs default stores under `<source>/data`
 * (module-relative paths) and some stores use cwd-relative paths. This suite therefore runs only from
 * a source copy under the OS temp directory with that copy as cwd, so every default store is an
 * owned temporary file. Run in place, it is skipped and imports nothing with storage side effects.
 */

const SOURCE_ROOT = realpathSync(resolve(dirname(databaseFile), ".."));
const HERMETIC = SOURCE_ROOT.startsWith(realpathSync(tmpdir()) + sep) && realpathSync(process.cwd()) === SOURCE_ROOT;
const PINNED_PI = (() => { try { resolveE1PiBinaries(process.env); return true; } catch { return false; } })();
const REPLY = "CONNECT-E1-REPLY-OK";
const CANARY = "CONNECT-PLAINTEXT-CANARY-beta";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function waitFor(condition: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !condition()) await new Promise((resolve) => setTimeout(resolve, 25));
}

describe.skipIf(!HERMETIC)("ENC-12 finding 1: Connect import of an encrypted workspace (hermetic copy only)", () => {
  let modules: {
    manager: typeof import("./subscription-runtime");
    composition: typeof import("../server/bootstrap/workspace-e1-composition");
    broker: typeof import("../signing/capability-broker");
    agents: typeof import("./agent-definition-store");
    subscriptions: typeof import("./workspace-subscription-store");
  };
  beforeAll(async () => {
    modules = {
      manager: await import("./subscription-runtime"),
      composition: await import("../server/bootstrap/workspace-e1-composition"),
      broker: await import("../signing/capability-broker"),
      agents: await import("./agent-definition-store"),
      subscriptions: await import("./workspace-subscription-store"),
    };
  });

  /** Production-shaped wiring; only the bot key vault (test key) and the backend health probe are fakes. */
  async function enroll(serverMode: "encrypted" | "unknown" | "standard") {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const owner = await createOwnerWorkspace(nowSeconds);
    const nstack = startNStackDouble({ policyEventId: owner.init.policyEvent.id, members: [OWNER_PK, BOT_PK] });
    cleanups.push(nstack.stop);
    nstack.state.anchors.set(owner.invite.anchorEvent.id, owner.invite.anchorEvent);
    nstack.state.epochs = [owner.init.epochEvent];
    nstack.state.policyEvent = owner.init.policyEvent;
    nstack.state.policies = [owner.init.policyEvent];
    if (serverMode === "unknown") nstack.state.capabilities = null;
    if (serverMode === "standard") nstack.state.mode = "standard";
    const model = startReplyModelDouble(REPLY);
    cleanups.push(model.stop);
    const dataDir = mkdtempSync(join(SOURCE_ROOT, "data", "e1-connect-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const now = new Date().toISOString();
    const botRecord = { id: "bot-key", userNpub: OWNER_NPUB, botNpub: BOT_NPUB, botPubkeyHex: BOT_PK, displayName: "bot", encryptedToUser: "x", encryptedEscrow: "x", escrowUuid: "e", isActive: 1, createdAt: now, updatedAt: now } as any;
    const botKeyStore = { getActiveKeyForUser: () => botRecord, getActiveKeyForBotNpub: (npub: string) => (npub === BOT_NPUB ? botRecord : null) };
    const keyVault = { provision: () => undefined, remove: async () => undefined, withKey: async (_record: unknown, fn: (key: Uint8Array) => unknown) => await fn(new Uint8Array(BOT_SK)) } as any;
    modules.agents.agentDefinitionStore.save({
      agentId: "wm-one", label: "One", botNpub: BOT_NPUB, workspaceOwnerNpub: OWNER_NPUB, groupNpubs: [], workingDirectory: dataDir, managedByNpub: OWNER_NPUB,
      enabled: true, archived: false, capabilities: ["chat_intercept"], createdAt: now, updatedAt: now,
      directChat: { enabled: true, sessionAgent: "codex", directory: dataDir, model: null, idleRetentionMinutes: 60 },
    } as any);

    const manager = new modules.manager.WorkspaceSubscriptionManager({
      botKeyStore, brokerKeyVault: keyVault, getInstanceIdentity: () => null,
      checkBackendHealth: async () => ({ healthStatus: "healthy", diagnostic: { ok: true, code: null, message: "ok", at: now, details: {} } }),
      dispatchAgentWorkingDirectory: join(dataDir, "dispatch"),
      flightDeckPgEventPollIntervalMs: 50,
    } as any);
    cleanups.push(() => manager.shutdown());
    const foundation = modules.composition.createWorkspaceE1Foundation(dataDir);
    const broker = new modules.broker.CapabilityBroker({
      getSession: (id: string) => foundation.executors.get(id), botKeyStore, keyVault, workspaceE1ProtectedState: foundation.protectedState,
    } as any);
    const e1 = modules.composition.createWorkspaceE1Runtime({
      foundation, broker, botKeyStore, keyVault,
      getSession: (id) => foundation.executors.get(id),
      getRuntimeContext: (subscriptionId) => {
        const context = manager.getFlightDeckRuntimeContext(subscriptionId);
        return context ? { ...context, subscriptionId } : null;
      },
      listNativeSessions: () => [],
      listSubscriptions: () => modules.subscriptions.workspaceSubscriptionStore.listAll(),
      stopNativeSession: async () => undefined,
      wingmanUrl: "http://127.0.0.1:9",
      env: { ...process.env, WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1", ENC_ISO_MODEL_BASE_URL: `${model.url}/v1`, ENC_ISO_MODEL_ID: "probe" },
    });
    manager.setWorkspaceE1Runtime(e1.subscriptionRuntime);

    const url = nstack.url;
    const token = Buffer.from(JSON.stringify({ direct_https_url: url, service_npub: "npub1service", workspace_owner_npub: OWNER_NPUB, app_npub: OWNER_NPUB })).toString("base64url");
    const imported = await manager.importAgentConnectPackage({ managedByNpub: OWNER_NPUB, agentProfileId: "wm-one", packageJson: {
      kind: "coworker_agent_connect", version: 5, generated_at: now,
      service: { direct_https_url: url, service_npub: "npub1service", health_url: `${url}/health` },
      workspace: { owner_npub: OWNER_NPUB, workspace_id: WS_ID, workspace_service_npub: "npub1workspaceone" },
      app: { app_npub: OWNER_NPUB }, connection_token: token, capabilities: ["chat_intercept"],
    } as any });
    const subscriptionId = imported.subscription.subscriptionId;
    const record = () => modules.subscriptions.workspaceSubscriptionStore.getBySubscriptionId(subscriptionId)!;
    const inboxRequests = () => nstack.state.requests.filter((r) => r.path.includes("/agent-notifications"));
    return { owner, nstack, model, foundation, broker, e1, manager, record, inboxRequests, nowSeconds };
  }

  test.skipIf(!PINNED_PI)("accept-invite binds the Connect subscription, the loop self-installs and replies through E1, and no legacy inbox route is called", async () => {
    const rt = await enroll("encrypted");
    await waitFor(() => rt.foundation.expectations.isEncryptedExpected(WS_ID));
    expect(rt.foundation.expectations.isEncryptedExpected(WS_ID)).toBe(true);

    const secret = Buffer.from(rt.owner.invite.inviteSecret!).toString("base64url");
    const ia = verifyInviteAnchorEvent(rt.owner.invite.anchorEvent);
    const inviteToken = Buffer.from(JSON.stringify([
      "wm-e1-invite", "1", new URL(rt.nstack.url).origin, WS_ID, ia.inviter_pubkey, rt.owner.invite.anchorEvent.id, ia.epoch_manifest_digest, ia.key_commitment, secret,
    ])).toString("base64url");
    const acceptUrl = new URL("http://127.0.0.1/api/workspace-encryption/control/accept-invite");
    const accepted = await rt.e1.controlPlane.handle(new Request(acceptUrl.toString(), { method: "POST", body: JSON.stringify({ botNpub: BOT_NPUB, inviteToken }) }), acceptUrl, "POST", { ownerNpub: OWNER_NPUB, via: "delegated" });
    expect(accepted?.status).toBe(200);
    const granted = await rt.owner.ownerRing.issueInviteKeyGrants({
      workspace_uuid: WS_ID, inviterSecretKey: new Uint8Array(32).fill(0x11), anchorEvent: rt.owner.invite.anchorEvent,
      recipientProofEvent: rt.nstack.state.proofs[0]!, inviteSecret: rt.owner.invite.inviteSecret!,
    });
    rt.nstack.state.grants = [...granted.grantEvents];
    await waitFor(() => rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs.length > 0);
    expect(rt.broker.workspaceE1Custody.getStatus(BOT_PK, WS_ID).held_epochs).toEqual(["1"]);

    const message = await createOwnerMentionMessage(rt.owner.ownerRing, `Connect ${CANARY} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
    admitOwnerMessage(rt.nstack.state, message);
    await waitFor(() => rt.nstack.state.writes.length > 0, 60_000);
    expect(rt.nstack.state.writes).toHaveLength(1);
    expect(rt.nstack.state.writes[0]!.bodyText).not.toContain(REPLY); // ciphertext only
    expect(rt.model.requests.length).toBeGreaterThan(0);
    expect(rt.inboxRequests()).toEqual([]); // no ceiling read/classify, inbox subscription or poll
    expect(rt.record().lastErrorCode ?? null).toBeNull();
    expect(rt.record().sseStatus).toBe("connected");
  }, 90_000);

  test("unknown E1 status touches no legacy inbox route", async () => {
    const rt = await enroll("unknown");
    await waitFor(() => (rt.record().lastErrorCode ?? "").includes("e1_status_unknown"));
    expect(rt.record().lastErrorCode).toBe("agent_inbox_backoff:e1_status_unknown");
    expect(rt.inboxRequests()).toEqual([]);
    expect(rt.nstack.state.requests.some((r) => r.path.endsWith("/service"))).toBe(true);
  }, 30_000);

  test("a positively standard workspace keeps the ceiling-first strict inbox, after the E1 state read", async () => {
    const rt = await enroll("standard");
    await waitFor(() => rt.inboxRequests().some((r) => r.method === "GET" && r.path.endsWith("/agent-notifications")));
    const requests = rt.nstack.state.requests;
    const firstInbox = requests.findIndex((r) => r.path.includes("/agent-notifications"));
    expect(firstInbox).toBeGreaterThan(0);
    expect(requests.slice(0, firstInbox).some((r) => r.path.endsWith("/encryption/state"))).toBe(true);
    expect(rt.inboxRequests().slice(0, 2).map((r) => `${r.method} ${r.path.split("/agent-notifications")[1]}`)).toEqual(["GET /access-profile", "PUT /access-profile"]);
    expect(rt.inboxRequests().some((r) => r.method === "POST" && r.path.endsWith("/agent-notifications/subscriptions"))).toBe(true);
    expect(rt.foundation.expectations.isEncryptedExpected(WS_ID)).toBe(false);
    expect(rt.record().lastErrorCode ?? null).toBeNull();
  }, 30_000);
});
