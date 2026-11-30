import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import type { RequestAuthContext } from "../auth/request-context";
import { buildDefaultAgentCapabilityPolicy, normalizeAgentSigningMode, type ActiveSessionCapability, type IssuedSessionCapability } from "../signing/capability-broker";
import { FileSigningPolicyStore, SigningPolicyRegistry } from "../signing/signing-policy-registry";
import { handleSigningPolicyApi, type SigningPolicyRoutesContext } from "./signing-policy-routes";

const roots: string[] = [];
const adminAuth = { npub: "npub1admin", session: { npub: "npub1admin" } } as RequestAuthContext;
const memberAuth = { npub: "npub1member", session: { npub: "npub1member" } } as RequestAuthContext;
const anonymousAuth = { npub: null, session: null } as RequestAuthContext;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "wingman-signing-routes-"));
  roots.push(root);
  let reissues = 0;
  let inventoryReads = 0;
  let activeMode = "standard-agent";
  const capabilities: ActiveSessionCapability[] = [];
  const registry = new SigningPolicyRegistry(new FileSigningPolicyStore(join(root, "policies.json")), {
    forgejoCompletionUrl: "https://tower.example/api/v4/git/oidc/authorize/complete",
  });
  const baseline = buildDefaultAgentCapabilityPolicy({ towerUrl: "https://tower.example", autopilotUrl: "https://autopilot.example" });
  const ctx: SigningPolicyRoutesContext = {
    registry,
    listCapabilities: () => { inventoryReads += 1; return capabilities; },
    getActiveMode: () => ({ mode: normalizeAgentSigningMode(activeMode), configured: activeMode !== "standard-agent", updatedAt: null, source: null }),
    setActiveMode: (mode) => {
      activeMode = normalizeAgentSigningMode(mode);
      return { mode: normalizeAgentSigningMode(activeMode), configured: true, updatedAt: new Date().toISOString(), source: "app" };
    },
    buildBaselinePolicy: () => baseline,
    reissueSessionCapability: () => {
      reissues += 1;
      return {
        token: "must-not-leave-route",
        capabilityId: "cap-new",
        expiresAt: new Date().toISOString(),
        botNpub: "npub1bot",
        botPubkeyHex: "ab".repeat(32),
        policyRefs: [{ id: "builtin-default-agent", revision: 1 }],
      } satisfies IssuedSessionCapability;
    },
    ensureApiAccess: async (_action, _request, _url, auth) => {
      if (!auth.session) return Response.json({ error: "auth-required" }, { status: 401 });
      if (auth.npub !== adminAuth.npub) return Response.json({ error: "admin-only" }, { status: 403 });
      return null;
    },
    AccessActions: { SystemManage: "system:manage" },
  };
  const call = (path: string, method: "GET" | "POST" | "PUT" | "DELETE", auth: RequestAuthContext, body?: unknown) => {
    const url = new URL(`http://localhost${path}`);
    const request = new Request(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return handleSigningPolicyApi(request, url, method, auth, ctx) as Promise<Response>;
  };
  return { call, registry, capabilities, get reissues() { return reissues; }, get inventoryReads() { return inventoryReads; } };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("signing policy admin routes", () => {
  test("denies unauthenticated and non-admin requests before policy or session data is read", async () => {
    const f = fixture();
    expect((await f.call("/api/admin/signing-policies", "GET", anonymousAuth)).status).toBe(401);
    expect((await f.call("/api/admin/signing-policies", "GET", memberAuth)).status).toBe(403);
    expect((await f.call("/api/admin/signing-policies/sessions/session-a/reissue", "POST", memberAuth, {})).status).toBe(403);
    expect(f.inventoryReads).toBe(0);
    expect(f.reissues).toBe(0);
  });

  test("only administrators can save exact FIPS targets through the supported API", async () => {
    const f = fixture();
    const origin = "http://npub109684nue495hq240u3dqzyf2kltk23u3mqkk9l44ga6szed4jcysramf74.fips:43100";
    const draft = {
      id: "mesh-policy", name: "Mesh policy", description: "Exact mesh health read", enabled: true,
      operations: ["nip98.sign"], eventKinds: [27_235], nostrKindRules: [],
      nip98Targets: [{ origin, methods: ["GET"], exactPaths: ["/health"], pathPrefixes: [], requireBodyHash: false }],
      assignments: { profileIds: ["profile-a"], workspaceIds: ["workspace-a"] },
    };
    for (const [auth, status] of [[anonymousAuth, 401], [memberAuth, 403]] as const) {
      expect((await f.call("/api/admin/signing-policies", "POST", auth, draft)).status).toBe(status);
      expect(f.registry.get(draft.id)).toBeNull();
    }
    const saved = await f.call("/api/admin/signing-policies", "POST", adminAuth, draft);
    expect(saved.status).toBe(201);
    expect((await saved.json()).policy.nip98Targets[0].origin).toBe(origin);
    const rejected = await f.call("/api/admin/signing-policies/mesh-policy", "PUT", adminAuth, {
      ...draft, nip98Targets: [{ ...draft.nip98Targets[0], origin: "http://localhost:43100" }],
    });
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error).toContain("checksummed-npub");
    expect(f.registry.get(draft.id)?.revision).toBe(1);
    expect(f.reissues).toBe(0);
  });

  test("allows an administrator to read policies and deliberately reissue without returning a bearer", async () => {
    const f = fixture();
    const list = await f.call("/api/admin/signing-policies", "GET", adminAuth);
    expect(list.status).toBe(200);
    const listPayload = await list.json() as { activeMode: string; modes: Array<{ id: string }>; policies: unknown[] };
    expect(listPayload.activeMode).toBe("standard-agent");
    expect(listPayload.modes.map((mode) => mode.id)).toEqual(["none", "standard-agent", "full-nostr", "full-agent"]);
    expect(listPayload.policies.length).toBe(2);
    const reissue = await f.call("/api/admin/signing-policies/sessions/session-a/reissue", "POST", adminAuth, {});
    expect(reissue.status).toBe(200);
    const payload = await reissue.json();
    expect(JSON.stringify(payload)).not.toContain("must-not-leave-route");
    expect(f.reissues).toBe(1);
  });

  test("sets the active signing mode and reissues active sessions without returning bearers", async () => {
    const f = fixture();
    f.capabilities.push({
      capabilityId: "cap-old", sessionId: "session-a", ownerNpub: "npub1owner", botNpub: "npub1bot",
      profileId: "profile-a", workspaceId: null, policyMode: "standard-agent",
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      policyRefs: [{ id: "builtin-default-agent", revision: 1 }],
    });

    const updated = await f.call("/api/admin/signing-policies/mode", "PUT", adminAuth, { mode: "full-agent" });
    expect(updated.status).toBe(200);
    const payload = await updated.json() as {
      activeMode: string;
      sessions: Array<{ sessionId: string; status: string; adoption: string }>;
    };
    expect(payload.activeMode).toBe("full-agent");
    expect(payload.sessions).toEqual([expect.objectContaining({
      sessionId: "session-a",
      status: "replacement-issued",
      adoption: "broker-client-adopts-on-next-signing-call",
    })]);
    expect(JSON.stringify(payload)).not.toContain("must-not-leave-route");
    expect(f.reissues).toBe(1);

    const list = await f.call("/api/admin/signing-policies", "GET", adminAuth);
    const listed = await list.json() as { activeMode: string; sessions: Array<{ policyState: string; staleReasons: string[] }> };
    expect(listed.activeMode).toBe("full-agent");
    expect(listed.sessions[0]).toMatchObject({ policyState: "stale", staleReasons: ["signing-mode"] });
  });

  test("mutates revisions and reports newly affected active capabilities as stale", async () => {
    const f = fixture();
    const template = f.registry.get("tower-forgejo-login")!;
    const update = {
      id: template.id,
      name: template.name,
      description: template.description,
      enabled: true,
      operations: template.operations,
      eventKinds: template.eventKinds,
      nostrKindRules: template.nostrKindRules,
      nip98Targets: template.nip98Targets,
      assignments: { profileIds: ["profile-a"], workspaceIds: [] },
    };
    f.capabilities.push({
      capabilityId: "cap-old", sessionId: "session-a", ownerNpub: "npub1owner", botNpub: "npub1bot",
      profileId: "profile-a", workspaceId: null, policyMode: "standard-agent", issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      policyRefs: [{ id: "builtin-default-agent", revision: 1 }],
    });
    const saved = await f.call("/api/admin/signing-policies/tower-forgejo-login", "PUT", adminAuth, update);
    expect(saved.status).toBe(200);
    expect((await saved.json() as { policy: { revision: number } }).policy.revision).toBe(2);
    const list = await f.call("/api/admin/signing-policies", "GET", adminAuth);
    const payload = await list.json() as { sessions: Array<{ policyState: string; currentPolicyRefs: Array<{ id: string; revision: number }> }> };
    expect(payload.sessions[0]).toMatchObject({
      policyState: "stale",
      currentPolicyRefs: expect.arrayContaining([{ id: "tower-forgejo-login", revision: 2 }]),
    });
    const history = await f.call("/api/admin/signing-policies/tower-forgejo-login/history", "GET", adminAuth);
    expect((await history.json() as { history: unknown[] }).history).toHaveLength(2);
  });

  test("deletes only custom policies as admin, preserves history, and leaves existing bearers stale", async () => {
    const f = fixture();
    const draft = {
      id: "obsolete-policy", name: "Obsolete policy", description: "Temporary custom signer", enabled: true,
      operations: ["nostr.sign"], eventKinds: [31_337], nip98Targets: [],
      assignments: { profileIds: ["profile-a"], workspaceIds: [] },
      nostrKindRules: [{
        kind: 31_337, maxContentBytes: 64, maxTags: 4, maxTagBytes: 512,
        allowedTagNames: ["scope"], requiredTags: [["scope", "obsolete"]],
      }],
    };
    expect((await f.call("/api/admin/signing-policies", "POST", adminAuth, draft)).status).toBe(201);
    f.capabilities.push({
      capabilityId: "cap-old", sessionId: "session-a", ownerNpub: "npub1owner", botNpub: "npub1bot",
      profileId: "profile-a", workspaceId: null, policyMode: "standard-agent", issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      policyRefs: [{ id: "builtin-default-agent", revision: 1 }, { id: draft.id, revision: 1 }],
    });

    expect((await f.call(`/api/admin/signing-policies/${draft.id}`, "DELETE", memberAuth)).status).toBe(403);
    expect(f.registry.get(draft.id)).not.toBeNull();

    const deleted = await f.call(`/api/admin/signing-policies/${draft.id}`, "DELETE", adminAuth);
    expect(deleted.status).toBe(200);
    const payload = await deleted.json() as {
      consequence: string;
      history: Array<{ action: string }>;
      sessions: Array<{ policyState: string; policyRefs: Array<{ id: string }>; currentPolicyRefs: Array<{ id: string }> }>;
    };
    expect(payload.consequence).toContain("Existing issued capabilities are not mutated");
    expect(payload.history.map((entry) => entry.action)).toEqual(["deleted", "created"]);
    expect(payload.sessions[0].policyState).toBe("stale");
    expect(payload.sessions[0].policyRefs).toContainEqual({ id: draft.id, revision: 1 });
    expect(payload.sessions[0].currentPolicyRefs).not.toContainEqual({ id: draft.id, revision: 1 });
    expect(f.registry.get(draft.id)).toBeNull();
    expect(f.registry.resolveReferences({ profileId: "profile-a" })).toEqual([{ id: "builtin-default-agent", revision: 1 }]);

    const history = await f.call(`/api/admin/signing-policies/${draft.id}/history`, "GET", adminAuth);
    expect(history.status).toBe(200);
    expect((await history.json() as { history: unknown[] }).history).toHaveLength(2);
    expect((await f.call("/api/admin/signing-policies/builtin-default-agent", "DELETE", adminAuth)).status).toBe(400);
    expect((await f.call("/api/admin/signing-policies/tower-forgejo-login", "DELETE", adminAuth)).status).toBe(400);
  });
});

test("App Data approval can only be installed and changed through administrator policy routes", async () => {
  const { nip19 } = await import("nostr-tools");
  const f = fixture();
  const workspaceId = "2e5caefd-dd65-45d2-b747-ee874e8e5fc9";
  const draft = { id: "data-app", name: "Data app", description: "Explicit data namespace approval", enabled: true,
    operations: ["nip98.sign"], eventKinds: [27_235], nostrKindRules: [], nip98Targets: [],
    appDataBindings: [{ workspaceId, appNpub: nip19.npubEncode("12".repeat(32)), origin: "https://tower.example" }],
    assignments: { profileIds: ["profile-a"], workspaceIds: [workspaceId] } };
  const base = "/api/admin/signing-policies";
  expect((await f.call(base, "POST", memberAuth, draft)).status).toBe(403);
  expect(f.registry.get(draft.id)).toBeNull();
  expect((await f.call(base, "POST", adminAuth, draft)).status).toBe(201);
  expect(f.registry.get(draft.id)?.appDataBindings).toEqual(draft.appDataBindings);
  expect((await f.call(`${base}/${draft.id}`, "PUT", memberAuth, { ...draft, appDataBindings: [] })).status).toBe(403);
  expect((await f.call(`${base}/${draft.id}`, "DELETE", memberAuth)).status).toBe(403);
  expect(f.registry.get(draft.id)?.appDataBindings).toEqual(draft.appDataBindings);
});
