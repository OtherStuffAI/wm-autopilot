import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, verifyEvent } from "nostr-tools";
import type { SessionSnapshot } from "../agents/process-manager";
import type { RequestAuthContext } from "../auth/request-context";
import { BackendConnectionStore } from "../agent-chat/backend-connection-store";
import { WorkspaceSubscriptionStore } from "../agent-chat/workspace-subscription-store";
import { setTowerTransportRuntimeForTests } from "../agent-chat/tower-transport-runtime";
import { callCapabilityBrokerResponse } from "./capability-client";
import { createWingmanMcpApiHandler, type WingmanMcpApiDependencies } from "./wingman-api";
import { handleWingmanMcpRoute } from "../server/wingman-mcp-route";
import { handleSigningPolicyApi } from "../server/signing-policy-routes";
import { AgentSigningModeSettings } from "../signing/agent-signing-mode-settings";
import { CapabilityBroker } from "../signing/capability-broker";
import { createLiveAdminSigningTargets } from "../signing/configured-tower-signing-targets";
import { SessionCapabilityIssuer } from "../signing/session-capability-issuer";
import { FileSigningPolicyStore, SigningPolicyRegistry } from "../signing/signing-policy-registry";
import { InstanceSettingsStore } from "../storage/instance-settings-store";
import { FlightDeckPgClient, resolveFlightDeckPgConfig } from "../flightdeck-pg/client";
import { runFlightDeckPgCli } from "../flightdeck-pg/cli";

const roots: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const savedEnv = {
  SESSION_ID: process.env.SESSION_ID,
  WINGMAN_URL: process.env.WINGMAN_URL,
  WINGMAN_BROKER_URL: process.env.WINGMAN_BROKER_URL,
  WINGMAN_CAPABILITY: process.env.WINGMAN_CAPABILITY,
  BOT_NPUB: process.env.BOT_NPUB,
  BOT_PUBKEY_HEX: process.env.BOT_PUBKEY_HEX,
};

beforeEach(() => {
  setTowerTransportRuntimeForTests(null);
});

afterEach(() => {
  setTowerTransportRuntimeForTests(null);
  servers.splice(0).forEach((server) => server.stop(true));
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

interface TowerCapture {
  method: string;
  url: string;
  pathname: string;
  headers: Record<string, string>;
  bodyText: string;
}

interface HarnessOptions {
  initialMode?: "none" | "standard-agent" | "full-nostr" | "full-agent";
  isBotAdmin?: boolean;
  shareConnectionWithBot?: boolean;
  omitBackendConnection?: boolean;
  fips?: boolean;
  basePath?: string;
  e1Workspaces?: string[];
  projectTools?: boolean;
  redirectPaths?: string[];
}

function createCompositionHarness(options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "xws-transport-"));
  roots.push(root);

  const botSecret = generateSecretKey();
  const botPubkeyHex = getPublicKey(botSecret);
  const botNpub = nip19.npubEncode(botPubkeyHex);
  const ownerNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
  const serviceNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
  const appNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));

  const towerCaptures: TowerCapture[] = [];
  const meshHealthCalls: string[] = [];
  const meshRequestCalls: TowerCapture[] = [];
  const storedObjects = new Map<string, { workspaceId: string; bytes: Uint8Array; contentType: string }>();

  const handleTowerRequest = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const bodyText = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
    const capture: TowerCapture = {
      method: request.method,
      url: request.url,
      pathname: url.pathname,
      headers: Object.fromEntries(request.headers.entries()),
      bodyText,
    };
    towerCaptures.push(capture);
    if (url.hostname.endsWith(".fips")) meshRequestCalls.push(capture);

    const basePath = (options.basePath ?? "").replace(/\/+$/, "");
    const relPath = basePath && url.pathname.startsWith(`${basePath}/`)
      ? url.pathname.slice(basePath.length)
      : url.pathname;

    if (options.redirectPaths?.includes(relPath)) {
      return new Response(null, { status: 302, headers: { location: "https://redirected.invalid/escape" } });
    }
    if (relPath === "/health") {
      return Response.json({ ok: true, service_npub: serviceNpub });
    }

    // Verify NIP-98 signature on every Tower API request just like real NStack.
    const auth = request.headers.get("authorization") ?? "";
    if (!auth.startsWith("Nostr ")) return Response.json({ error: "missing_auth" }, { status: 401 });
    const event = JSON.parse(Buffer.from(auth.slice(6), "base64").toString("utf8"));
    if (!verifyEvent(event) || event.kind !== 27235 || event.pubkey !== botPubkeyHex) {
      return Response.json({ error: "invalid_auth" }, { status: 401 });
    }
    const uTag = event.tags.find((tag: string[]) => tag[0] === "u")?.[1];
    const methodTag = event.tags.find((tag: string[]) => tag[0] === "method")?.[1];
    if (uTag !== request.url || methodTag !== request.method) {
      return Response.json({ error: "nip98_mismatch", expected: request.url, actual: uTag }, { status: 401 });
    }

    if (relPath === "/api/v4/flightdeck-pg/service") {
      return Response.json({ service_npub: serviceNpub, protocol_version: 2 });
    }
    if (relPath === "/api/v4/flightdeck-pg/workspaces") {
      return Response.json({
        workspaces: [{ workspace_id: "ws-a" }, { workspace_id: "ws-b" }],
        next_cursor: null,
      });
    }
    if (relPath.startsWith("/api/v4/flightdeck-pg/workspaces/ws-denied")) {
      return Response.json({ error: "Not a member of ws-denied", code: "workspace_forbidden" }, { status: 403 });
    }
    const prepareMatch = /^\/api\/v4\/flightdeck-pg\/workspaces\/([^/]+)\/storage\/prepare$/.exec(relPath);
    if (prepareMatch && request.method === "POST") {
      const objectId = "11111111-1111-4111-8111-111111111111";
      const payload = JSON.parse(bodyText || "{}");
      storedObjects.set(objectId, {
        workspaceId: decodeURIComponent(prepareMatch[1]!),
        bytes: new Uint8Array(),
        contentType: String(payload.content_type || "application/octet-stream"),
      });
      return Response.json({ object_id: objectId }, { status: 201 });
    }
    const uploadMatch = /^\/api\/v4\/storage\/([^/]+)$/.exec(relPath);
    if (uploadMatch && request.method === "PUT") {
      const obj = storedObjects.get(uploadMatch[1]!);
      if (!obj) return Response.json({ error: "not_found" }, { status: 404 });
      const payload = JSON.parse(bodyText || "{}");
      obj.bytes = new Uint8Array(Buffer.from(String(payload.base64_data || ""), "base64"));
      return Response.json({ ok: true, object_id: uploadMatch[1] });
    }
    const completeMatch = /^\/api\/v4\/storage\/([^/]+)\/complete$/.exec(relPath);
    if (completeMatch && request.method === "POST") {
      const obj = storedObjects.get(completeMatch[1]!);
      if (!obj) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({ object_id: completeMatch[1], completed_at: "2026-12-10T00:00:00.000Z" });
    }
    const contentMatch = /^\/api\/v4\/storage\/([^/]+)(?:\/content)?$/.exec(relPath);
    if (contentMatch && request.method === "GET") {
      const obj = storedObjects.get(contentMatch[1]!);
      if (!obj) return Response.json({ error: "not_found" }, { status: 404 });
      if (relPath.endsWith("/content")) {
        return new Response(obj.bytes, { status: 200, headers: { "content-type": obj.contentType } });
      }
      return Response.json({
        object_id: contentMatch[1],
        content_type: obj.contentType,
        content_url: `${url.origin}${basePath}/api/v4/storage/${contentMatch[1]}/content`,
      });
    }
    if (/^\/api\/v4\/flightdeck-pg\/workspaces\/[^/]+\/record-sync/.test(relPath)) {
      return Response.json({ protocol_version: 2, workspace: relPath.split("/")[5] });
    }
    return Response.json({
      ok: true,
      method: request.method,
      path: relPath,
      workspaceHeader: request.headers.get("x-flightdeck-pg-workspace-id"),
      body: bodyText ? JSON.parse(bodyText) : null,
    });
  };

  const normalizedBasePath = (options.basePath ?? "").replace(/\/+$/, "");
  const towerOrigin = "https://tower.example";
  const logicalTowerBaseUrl = `${towerOrigin}${normalizedBasePath}`;
  const fipsOrigin = `http://${serviceNpub}.fips:43100`;
  const fipsBaseUrl = `${fipsOrigin}${normalizedBasePath}`;

  const connections = new BackendConnectionStore(join(root, "connections.sqlite"));
  const subscriptions = new WorkspaceSubscriptionStore(join(root, "subscriptions.sqlite"));

  const createdConn = connections.createDefault({
    managedByNpub: ownerNpub,
    backendBaseUrl: logicalTowerBaseUrl,
    serviceNpub,
  });
  createdConn.transport = options.fips
    ? {
        mode: "fips",
        httpsEndpoint: logicalTowerBaseUrl,
        fipsEndpoint: fipsBaseUrl,
        expectedServiceNpub: serviceNpub,
      }
    : {
        mode: "https",
        httpsEndpoint: logicalTowerBaseUrl,
        fipsEndpoint: null,
        expectedServiceNpub: serviceNpub,
      };
  if (options.shareConnectionWithBot) {
    createdConn.sharePolicy = "shared_service";
  }
  connections.save(createdConn);

  const createdSub = subscriptions.createDefault({
    managedByNpub: ownerNpub,
    workspaceOwnerNpub: ownerNpub,
    backendBaseUrl: logicalTowerBaseUrl,
    towerServiceNpub: serviceNpub,
    workspaceId: "ws-a",
    botNpub,
    sourceAppNpub: appNpub,
    backendConnectionId: options.omitBackendConnection ? null : createdConn.backendConnectionId,
  });
  const subscriptionId = createdSub.subscriptionId;
  subscriptions.save(createdSub);

  setTowerTransportRuntimeForTests({
    connection: (id) => connections.getById(id),
    subscription: (id) => subscriptions.getBySubscriptionId(id),
    transportDeps: {
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        handleTowerRequest(input instanceof Request ? input : new Request(input.toString(), init))) as typeof fetch,
      resolveMesh: async () => "fd00::1",
      requestMesh: async (url, _address, init) => {
        if (url.pathname === "/health") {
          meshHealthCalls.push(url.toString());
          return Response.json({ ok: true, service_npub: serviceNpub });
        }
        return handleTowerRequest(new Request(url.toString(), init));
      },
    },
  });

  const botRecord = {
    id: "bot-1",
    userNpub: ownerNpub,
    botNpub,
    botPubkeyHex,
    displayName: "Bot",
    encryptedToUser: "fixture",
    encryptedEscrow: "fixture",
    escrowUuid: "fixture",
    isActive: 1 as const,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  };

  let session = {
    id: crypto.randomUUID(),
    npub: ownerNpub,
    status: "running",
    metadata: {
      AGENT: false,
      flightdeckSubscriptionId: subscriptionId,
      flightdeckBackendConnectionId: options.omitBackendConnection ? null : createdConn.backendConnectionId,
      flightdeckTowerServiceNpub: serviceNpub,
      flightdeckWorkspaceId: "ws-a",
      flightdeckChannelId: "ch-a",
      flightdeckThreadId: "th-a",
      flightdeckAgentNpub: botNpub,
      agentChatBotNpub: botNpub,
      ...(options.projectTools ? { role: "completed-turn", nativeProjectTools: true } : {}),
    },
  } as unknown as SessionSnapshot;

  const sessionManager = {
    getSession: (id: string) => (id === session.id ? session : undefined),
    bindSessionCapabilityIdentity: (_id: string, bot: string, profile: string) => {
      session = { ...session, metadata: { ...session.metadata, agentProfileId: profile, agentChatBotNpub: bot } };
      return session;
    },
  };

  const settings = new AgentSigningModeSettings(new InstanceSettingsStore(join(root, "settings.sqlite")));
  if (options.initialMode) {
    settings.setMode(options.initialMode, ownerNpub);
  }
  const registry = new SigningPolicyRegistry(new FileSigningPolicyStore(join(root, "policies.json")), {
    forgejoCompletionUrl: `${logicalTowerBaseUrl}/api/v4/git/oidc/authorize/complete`,
  });
  const profile = { agentId: "builder", botNpub, enabled: true };

  let wingmanOrigin = "http://127.0.0.1:0";
  const broker = new CapabilityBroker({
    getSession: sessionManager.getSession,
    botKeyStore: { getActiveKeyForUser: () => botRecord, getActiveKeyForBotNpub: () => botRecord },
    keyVault: { withKey: async (_record, op) => op(new Uint8Array(botSecret)) },
    isAdminNpub: (npub) => options.isBotAdmin === true && npub === botNpub,
    liveNip98Targets: (input) => createLiveAdminSigningTargets({
      autopilotUrl: wingmanOrigin,
      isAdminNpub: (npub) => options.isBotAdmin === true && npub === botNpub,
      listAvailableConnections: (npub) => connections.listAvailableForManagerNpub(npub),
    })(input),
  });

  const e1Set = new Set(options.e1Workspaces ?? []);
  const mcpApiHandler = createWingmanMcpApiHandler({
    authorizeFlightDeckTransport: (request, input) => broker.authorizeTransportTarget(request, input),
    isWorkspaceE1Expected: (wsId) => e1Set.has(wsId),
    getSession: (id) => sessionManager.getSession(id) ?? null,
    listSessions: () => [session],
    resolveFlightDeckDirectContext: () => ({
      subscriptionId,
      backendConnectionId: options.omitBackendConnection ? null : createdConn.backendConnectionId,
      backendBaseUrl: logicalTowerBaseUrl,
      appNpub,
      botIdentity: { botNpub, botPubkeyHex, botSecret },
    }),
  } as unknown as WingmanMcpApiDependencies);

  let issuer!: SessionCapabilityIssuer;
  const wingmanServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/admin/signing-policies")) {
        const res = await handleSigningPolicyApi(request, url, request.method as any, { npub: ownerNpub } as RequestAuthContext, {
          registry,
          listCapabilities: () => broker.listActiveCapabilities(),
          getActiveMode: () => settings.snapshot(),
          setActiveMode: (value, actor) => settings.setMode(value, actor),
          buildBaselinePolicy: () => { throw new Error("Inventory not requested"); },
          reissueSessionCapability: (id) => issuer.reissue(id),
          ensureApiAccess: async () => null,
          AccessActions: { SystemManage: "system:manage" },
        });
        if (res) return res;
      }
      if (url.pathname.startsWith("/api/mcp/capabilities")) {
        return (await broker.handle(request, url, request.method)) ?? new Response("Not found", { status: 404 });
      }
      if (url.pathname.startsWith("/api/mcp/wingman")) {
        return await handleWingmanMcpRoute(request, url, request.method, {
          capabilityBrokerApiHandler: (req, u, m) => broker.handle(req, u, m),
          wingmanMcpApiHandler: mcpApiHandler,
        });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  servers.push(wingmanServer);
  wingmanOrigin = wingmanServer.url.origin;

  issuer = new SessionCapabilityIssuer({
    broker,
    registry,
    getManager: () => sessionManager,
    sharedAgentDispatch: false,
    adminNpub: null,
    towerUrl: options.fips ? fipsOrigin : towerOrigin,
    autopilotUrl: wingmanOrigin,
    getSigningMode: () => settings.getMode(),
    listProfiles: () => [profile],
    getDefaultProfile: () => profile,
    getActiveByBotNpub: () => botRecord,
    ensureProvisioned: () => {},
    listTowerUrls: () => [options.fips ? fipsOrigin : towerOrigin],
  });

  const issued = issuer.issue({ sessionId: session.id, ownerNpub, workspaceId: "ws-a" });
  const brokerContext = {
    wingmanUrl: wingmanOrigin,
    sessionId: session.id,
    capabilityToken: issued.token,
  };

  const makeClient = () => {
    process.env.SESSION_ID = session.id;
    process.env.WINGMAN_URL = wingmanOrigin;
    process.env.WINGMAN_BROKER_URL = wingmanOrigin;
    process.env.WINGMAN_CAPABILITY = brokerContext.capabilityToken;
    process.env.BOT_NPUB = botNpub;
    process.env.BOT_PUBKEY_HEX = botPubkeyHex;
    return new FlightDeckPgClient(resolveFlightDeckPgConfig({
      towerUrl: logicalTowerBaseUrl,
      wingmanUrl: wingmanOrigin,
      appNpub,
      botCrypto: true,
      sessionId: session.id,
      initialContext: {
        workspace: {
          workspaceId: "ws-a",
          backendBaseUrl: logicalTowerBaseUrl,
          sourceAppNpub: appNpub,
          subscriptionId,
        },
      },
    }));
  };

  const setMode = (mode: string) =>
    fetch(new URL("/api/admin/signing-policies/mode", wingmanOrigin), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    });

  return {
    root,
    session,
    ownerNpub,
    botSecret,
    botPubkeyHex,
    botNpub,
    appNpub,
    serviceNpub,
    logicalTowerBaseUrl,
    fipsBaseUrl,
    fipsOrigin,
    towerOrigin,
    wingmanOrigin,
    broker,
    registry,
    issuer,
    profile,
    brokerContext,
    towerCaptures,
    meshHealthCalls,
    meshRequestCalls,
    storedObjects,
    makeClient,
    setMode,
  };
}

describe("cross-workspace transport aligned with effective signing authority (production composition)", () => {
  test("mode matrix (full-agent, standard-agent, full-nostr, none, projectTools) + NStack ACL + namespace/origin/traversal guards", async () => {
    const h = createCompositionHarness({ initialMode: "full-agent" });
    const client = h.makeClient();

    // full-agent permits workspace/service discovery and cross-workspace reads/writes on the bound connection.
    expect((await client.listWorkspaces()) as any).toMatchObject({ workspaces: [{ workspace_id: "ws-a" }, { workspace_id: "ws-b" }] });
    const servicePrepare = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/service`,
      method: "GET",
    }, h.brokerContext);
    expect(servicePrepare.status).toBe(200);
    expect(await client.listScopes("ws-b")).toMatchObject({ ok: true, method: "GET", path: "/api/v4/flightdeck-pg/workspaces/ws-b/scopes" });
    expect(await client.patchTask("ws-b", "task-1", { title: "Updated" })).toMatchObject({
      ok: true,
      method: "PATCH",
      path: "/api/v4/flightdeck-pg/workspaces/ws-b/tasks/task-1",
    });

    // NStack ACL denial on another workspace is surfaced verbatim (transport does not spoof or mask ACL).
    await expect(client.listScopes("ws-denied")).rejects.toThrow(/Not a member of ws-denied|workspace_forbidden/);

    // Even in full-agent, transport STILL rejects non-FlightDeck routes, wrong methods on discovery,
    // other origins, cross-workspace record-sync, and path traversal.
    const deniedInFullAgent: Array<[string, string]> = [
      [`${h.logicalTowerBaseUrl}/api/admin/users`, "GET"],
      [`${h.logicalTowerBaseUrl}/api/v4/git/repos`, "GET"],
      [`${h.logicalTowerBaseUrl}/api/v5/workspaces/ws-b/apps/${h.appNpub}/records`, "GET"],
      [`${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces`, "POST"],
      [`${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/service`, "POST"],
      [`https://evil.example/api/v4/flightdeck-pg/workspaces/ws-b/tasks`, "GET"],
      [`${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/record-sync?protocol_version=2`, "GET"],
      [`${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a%2f..%2fws-b/tasks`, "GET"],
      [`${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a/../ws-b/tasks`, "GET"],
      [`${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a//tasks`, "GET"],
    ];
    for (const [url, method] of deniedInFullAgent) {
      const res = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
        action: "transport_prepare",
        url,
        method,
      }, h.brokerContext);
      expect([url, method, res.status]).toEqual([url, method, 403]);
    }

    // standard-agent and full-nostr deny ws-b and GET /workspaces, while keeping bound ws-a and storage.
    for (const mode of ["standard-agent", "full-nostr"] as const) {
      expect((await h.setMode(mode)).status).toBe(200);
      const deniedWsB = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
        action: "transport_prepare",
        url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`,
        method: "GET",
      }, h.brokerContext);
      expect([mode, deniedWsB.status]).toEqual([mode, 403]);
      const deniedList = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
        action: "transport_prepare",
        url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces`,
        method: "GET",
      }, h.brokerContext);
      expect([mode, deniedList.status]).toEqual([mode, 403]);
      const allowedWsA = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
        action: "transport_prepare",
        url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a/scopes`,
        method: "GET",
      }, h.brokerContext);
      expect([mode, allowedWsA.status]).toEqual([mode, 200]);
      const allowedStorage = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
        action: "transport_prepare",
        url: `${h.logicalTowerBaseUrl}/api/v4/storage/11111111-1111-4111-8111-111111111111/content`,
        method: "GET",
      }, h.brokerContext);
      expect([mode, allowedStorage.status]).toEqual([mode, 200]);
    }

    // none mode denies even transport_prepare on bound ws-a and storage.
    expect((await h.setMode("none")).status).toBe(200);
    for (const url of [
      `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a/scopes`,
      `${h.logicalTowerBaseUrl}/api/v4/storage/11111111-1111-4111-8111-111111111111/content`,
    ]) {
      const res = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
        action: "transport_prepare",
        url,
        method: "GET",
      }, h.brokerContext);
      expect([url, res.status]).toEqual([url, 403]);
    }

    // Dedicated projectTools session strips signing authority even if instance mode is full-agent.
    const pt = createCompositionHarness({ initialMode: "full-agent", projectTools: true });
    const ptRes = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${pt.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a/scopes`,
      method: "GET",
    }, pt.brokerContext);
    expect(ptRes.status).toBe(403);
  });

  test("POST-only custom policy (with requireBodyHash) and admin live discovery work end-to-end", async () => {
    const h = createCompositionHarness({ initialMode: "standard-agent", isBotAdmin: true, shareConnectionWithBot: true });
    h.registry.create({
      id: "ws-b-post-tasks",
      name: "POST-only ws-b tasks",
      description: "Allow POST only on ws-b tasks with body hash",
      enabled: true,
      operations: ["nip98.sign"],
      eventKinds: [27235],
      nostrKindRules: [],
      nip98Targets: [{
        origin: h.towerOrigin,
        methods: ["POST"],
        exactPaths: [],
        pathPrefixes: ["/api/v4/flightdeck-pg/workspaces/ws-b/tasks"],
        requireBodyHash: true,
      }],
      assignments: { profileIds: [h.profile.agentId], workspaceIds: [] },
    }, h.ownerNpub);
    h.issuer.reissue(h.session.id);

    // Prepare with POST succeeds (without body hash at prepare stage); GET is denied.
    const postPrepare = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/tasks`,
      method: "POST",
    }, h.brokerContext);
    expect(postPrepare.status).toBe(200);
    const getPrepare = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/tasks`,
      method: "GET",
    }, h.brokerContext);
    expect(getPrepare.status).toBe(403);

    // Full POST flow via FlightDeckPgClient succeeds (prepare threads POST -> nip98 hashes body -> request executes).
    const client = h.makeClient();
    const created = await client.moveTask("ws-b", "task-1", "ch-dest");
    expect(created).toMatchObject({ ok: true, method: "POST", path: "/api/v4/flightdeck-pg/workspaces/ws-b/tasks/task-1/move" });

    // POST transport_request without payload hash is rejected at execute stage even with a valid signature.
    const targetUrl = `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/tasks`;
    const bodylessEvent = finalizeEvent({
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      content: "",
      tags: [["u", targetUrl], ["method", "POST"]],
    }, h.botSecret);
    const missingHashReq = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: targetUrl,
      method: "POST",
      headers: [["authorization", `Nostr ${Buffer.from(JSON.stringify(bodylessEvent)).toString("base64")}`]],
      bodyBase64: null,
    }, h.brokerContext);
    expect(missingHashReq.status).toBe(400);

    // Admin live discovery in standard-agent permits GET /workspaces and GET /workspaces/ws-b/scopes, denies POST /scopes.
    expect((await client.listWorkspaces()) as any).toMatchObject({ workspaces: [{ workspace_id: "ws-a" }, { workspace_id: "ws-b" }] });
    expect(await client.listScopes("ws-b")).toMatchObject({ ok: true, method: "GET", path: "/api/v4/flightdeck-pg/workspaces/ws-b/scopes" });
    const deniedAdminPost = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`,
      method: "POST",
    }, h.brokerContext);
    expect(deniedAdminPost.status).toBe(403);
  });

  test("live mode upgrade and downgrade reissue race reject pre-signed ws-b and revoked-capability NIP-98 events", async () => {
    const h = createCompositionHarness({ initialMode: "standard-agent" });
    const wsBUrl = `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`;
    const wsAUrl = `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a/scopes`;

    // Initially blocked in standard-agent.
    expect((await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: wsBUrl,
      method: "GET",
    }, h.brokerContext)).status).toBe(403);

    // Upgrade to full-agent: running client adopts replacement on transport_prepare without restart.
    expect((await h.setMode("full-agent")).status).toBe(200);
    expect((await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: wsBUrl,
      method: "GET",
    }, h.brokerContext)).status).toBe(200);

    // Mint valid 60s NIP-98 tokens for ws-b and ws-a while in full-agent.
    const signedWsB = await callCapabilityBrokerResponse("/api/mcp/capabilities/nip98", { url: wsBUrl, method: "GET" }, h.brokerContext);
    expect(signedWsB.status).toBe(200);
    const { token: wsBAuth } = await signedWsB.json() as { token: string };
    const signedWsA = await callCapabilityBrokerResponse("/api/mcp/capabilities/nip98", { url: wsAUrl, method: "GET" }, h.brokerContext);
    expect(signedWsA.status).toBe(200);
    const { token: wsAAuth } = await signedWsA.json() as { token: string };

    // Downgrade to standard-agent BEFORE executing transport_request.
    expect((await h.setMode("standard-agent")).status).toBe(200);

    // Pre-signed ws-b request must be rejected after adopting downgraded capability.
    const downgradedWsB = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: wsBUrl,
      method: "GET",
      headers: [["authorization", wsBAuth]],
      bodyBase64: null,
    }, h.brokerContext);
    expect(downgradedWsB.status).toBe(403);
    expect(h.towerCaptures).toHaveLength(0);

    // Pre-signed ws-a request minted under the revoked capability must also be rejected by session-binding check.
    const staleWsA = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: wsAUrl,
      method: "GET",
      headers: [["authorization", wsAAuth]],
      bodyBase64: null,
    }, h.brokerContext);
    expect(staleWsA.status).toBe(403);
    expect(h.towerCaptures).toHaveLength(0);
  });

  test("missing connection fails closed and approved connection rejects 302 redirects without following", async () => {
    const missingConn = createCompositionHarness({ initialMode: "full-agent", omitBackendConnection: true });
    const prepRes = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${missingConn.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`,
      method: "GET",
    }, missingConn.brokerContext);
    expect(prepRes.status).toBe(403);
    expect(await prepRes.json()).toMatchObject({ error: "Approved Tower connection is required" });
    expect(missingConn.towerCaptures).toHaveLength(0);

    const redir = createCompositionHarness({
      initialMode: "full-agent",
      redirectPaths: ["/api/v4/flightdeck-pg/workspaces/ws-b/scopes"],
    });
    const client = redir.makeClient();
    await expect(client.listScopes("ws-b")).rejects.toThrow(/redirect/i);
  });

  test("FIPS target selection avoids unauthorized mesh verification, rewrites to .fips with exact signature, and HTTPS base path is enforced", async () => {
    const h = createCompositionHarness({
      initialMode: "standard-agent",
      fips: true,
    });

    // Unauthorized ws-b in standard-agent must fail BEFORE triggering live FIPS /health verification.
    const deniedFips = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`,
      method: "GET",
    }, h.brokerContext);
    expect(deniedFips.status).toBe(403);
    expect(h.meshHealthCalls).toHaveLength(0);

    // Custom policy pinned to exact .fips origin permits ws-b POST over FIPS without enabling full-agent.
    h.registry.create({
      id: "fips-ws-b-read",
      name: "FIPS ws-b read",
      description: "Allow GET on ws-b scopes via .fips origin",
      enabled: true,
      operations: ["nip98.sign"],
      eventKinds: [27235],
      nostrKindRules: [],
      nip98Targets: [{
        origin: h.fipsOrigin,
        methods: ["GET"],
        exactPaths: [],
        pathPrefixes: ["/api/v4/flightdeck-pg/workspaces/ws-b/scopes"],
        requireBodyHash: false,
      }],
      assignments: { profileIds: [h.profile.agentId], workspaceIds: [] },
    }, h.ownerNpub);
    h.issuer.reissue(h.session.id);

    // Authorized ws-b over FIPS rewrites to .fips, verifies mesh once, signs exact .fips URL, never falls back to HTTPS.
    const prepared = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`,
      method: "GET",
    }, h.brokerContext);
    expect(prepared.status).toBe(200);
    const { url: preparedUrl } = await prepared.json() as { url: string };
    expect(preparedUrl).toBe(`${h.fipsOrigin}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`);
    expect(h.meshHealthCalls).toHaveLength(1);

    const signed = await callCapabilityBrokerResponse("/api/mcp/capabilities/nip98", {
      url: preparedUrl,
      method: "GET",
    }, h.brokerContext);
    expect(signed.status).toBe(200);
    const { token } = await signed.json() as { token: string };
    const exec = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`,
      method: "GET",
      headers: [["authorization", token]],
      bodyBase64: null,
    }, h.brokerContext);
    expect(exec.status).toBe(200);
    expect(h.meshRequestCalls).toHaveLength(1);
    expect(h.meshRequestCalls[0]!.url).toBe(preparedUrl);
    expect(h.towerCaptures.filter((c) => !c.url.includes(".fips"))).toHaveLength(0);

    // HTTPS connection with base-path prefix enforces relative Flight Deck routes under that prefix.
    const bp = createCompositionHarness({ initialMode: "full-agent", basePath: "/tower" });
    const outsideBase = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${bp.towerOrigin}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`,
      method: "GET",
    }, bp.brokerContext);
    expect(outsideBase.status).toBe(403);
    const insideBase = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${bp.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/scopes`,
      method: "GET",
    }, bp.brokerContext);
    expect(insideBase.status).toBe(200);
  });

  test("malformed/tampered auth, duplicate tags, forwarding headers, and workspace header mismatch return 403", async () => {
    const h = createCompositionHarness({ initialMode: "full-agent" });
    const wsBUrl = `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/tasks`;
    const bodyText = JSON.stringify({ title: "legit" });
    const bodyHash = createHash("sha256").update(bodyText).digest("hex");

    // Malformed / missing authorization returns 403 (never 500).
    for (const authHeader of ["", "Bearer nope", "Nostr !!!not-base64!!!", `Nostr ${Buffer.from("not-json").toString("base64")}`]) {
      const res = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
        action: "transport_request",
        url: wsBUrl,
        method: "GET",
        headers: authHeader ? [["authorization", authHeader]] : [],
        bodyBase64: null,
      }, h.brokerContext);
      expect(res.status).toBe(403);
    }

    // Duplicate `u` tag rejected with 403.
    const dupTagEvent = finalizeEvent({
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      content: "",
      tags: [["u", wsBUrl], ["u", `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a/tasks`], ["method", "GET"]],
    }, h.botSecret);
    expect((await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: wsBUrl,
      method: "GET",
      headers: [["authorization", `Nostr ${Buffer.from(JSON.stringify(dupTagEvent)).toString("base64")}`]],
      bodyBase64: null,
    }, h.brokerContext)).status).toBe(403);

    // Tampered body bytes after signing rejected with 403.
    const signedPost = await callCapabilityBrokerResponse("/api/mcp/capabilities/nip98", {
      url: wsBUrl,
      method: "POST",
      bodyHash,
    }, h.brokerContext);
    const { token: postAuth } = await signedPost.json() as { token: string };
    expect((await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: wsBUrl,
      method: "POST",
      headers: [["authorization", postAuth]],
      bodyBase64: Buffer.from(JSON.stringify({ title: "tampered" })).toString("base64"),
    }, h.brokerContext)).status).toBe(403);

    // Forwarding header and mismatched workspace header rejected with 403.
    expect((await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: wsBUrl,
      method: "POST",
      headers: [["authorization", postAuth], ["x-forwarded-host", "evil.example"]],
      bodyBase64: Buffer.from(bodyText).toString("base64"),
    }, h.brokerContext)).status).toBe(403);
    expect((await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: wsBUrl,
      method: "POST",
      headers: [["authorization", postAuth], ["x-flightdeck-pg-workspace-id", "ws-a"]],
      bodyBase64: Buffer.from(bodyText).toString("base64"),
    }, h.brokerContext)).status).toBe(403);
    expect(h.towerCaptures).toHaveLength(0);
  });

  test("cross-workspace storage upload/download carries explicit workspace metadata and CLI rejects inherited channel", async () => {
    const h = createCompositionHarness({ initialMode: "full-agent" });
    const filePath = join(h.root, "diagram.png");
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    writeFileSync(filePath, pngBytes);

    const client = h.makeClient();
    const uploaded = await client.uploadFile("ws-b", "ch-b", filePath, "image/png");
    expect(uploaded).toMatchObject({ ok: true, method: "POST", path: "/api/v4/flightdeck-pg/workspaces/ws-b/channels/ch-b/files" });

    // Verify PUT and complete carried explicit destination workspace metadata header.
    const putReq = h.towerCaptures.find((c) => c.method === "PUT" && c.pathname.startsWith("/api/v4/storage/"));
    const completeReq = h.towerCaptures.find((c) => c.method === "POST" && c.pathname.endsWith("/complete"));
    expect(putReq?.headers["x-flightdeck-pg-workspace-id"]).toBe("ws-b");
    expect(completeReq?.headers["x-flightdeck-pg-workspace-id"]).toBe("ws-b");

    // Cross-workspace CLI file upload without --channel MUST NOT silently inherit bound ws-a's channelId.
    const cliFail = await runFlightDeckPgCli(["file", "upload", "--workspace", "ws-b", "--path", filePath, "--json"]);
    expect(cliFail.exitCode).toBe(1);
    expect(cliFail.stderr).toContain("Missing required channel id");

    // Explicit --workspace ws-b --channel ch-b succeeds via real CLI + broker + host transport.
    const cliOk = await runFlightDeckPgCli([
      "file", "upload", "--workspace", "ws-b", "--channel", "ch-b", "--path", filePath, "--content-type", "image/png", "--json",
    ]);
    expect([cliOk.exitCode, cliOk.stderr ?? ""]).toEqual([0, ""]);

    // Cross-workspace storage download reads private bytes through host transport with explicit workspace header.
    const downloadUrl = `${h.logicalTowerBaseUrl}/api/v4/storage/11111111-1111-4111-8111-111111111111/content`;
    const dlPrep = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: downloadUrl,
      method: "GET",
      headers: [["x-flightdeck-pg-workspace-id", "ws-b"]],
    }, h.brokerContext);
    expect(dlPrep.status).toBe(200);
    const dlSign = await callCapabilityBrokerResponse("/api/mcp/capabilities/nip98", { url: downloadUrl, method: "GET" }, h.brokerContext);
    const { token: dlAuth } = await dlSign.json() as { token: string };
    const dlExec = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_request",
      url: downloadUrl,
      method: "GET",
      headers: [["authorization", dlAuth], ["x-flightdeck-pg-workspace-id", "ws-b"]],
      bodyBase64: null,
    }, h.brokerContext);
    expect(dlExec.status).toBe(200);
    const dlPayload = await dlExec.json() as { status: number; bodyBase64: string };
    expect(dlPayload.status).toBe(200);
    expect(new Uint8Array(Buffer.from(dlPayload.bodyBase64, "base64"))).toEqual(pngBytes);
  });

  test("E1 encrypted-workspace and bounded record-sync boundaries hold even in full-agent", async () => {
    const h = createCompositionHarness({ initialMode: "full-agent", e1Workspaces: ["ws-e1"] });

    // Plaintext session cannot touch E1 workspace via workspace route or storage header.
    const e1Route = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-e1/tasks`,
      method: "GET",
    }, h.brokerContext);
    expect(e1Route.status).toBe(409);
    expect(await e1Route.json()).toMatchObject({ code: "unsupported_crypto_capability" });

    const e1Storage = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/storage/11111111-1111-4111-8111-111111111111/content`,
      method: "GET",
      headers: [["x-flightdeck-pg-workspace-id", "ws-e1"]],
    }, h.brokerContext);
    expect(e1Storage.status).toBe(409);
    expect(await e1Storage.json()).toMatchObject({ code: "unsupported_crypto_capability" });

    // Bounded record-sync works for bound ws-a and refuses ws-b even in full-agent.
    const rsWsB = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-b/record-sync?protocol_version=2`,
      method: "GET",
      recordSync: true,
    }, h.brokerContext);
    expect(rsWsB.status).toBe(403);

    const rsWsAUrl = `${h.logicalTowerBaseUrl}/api/v4/flightdeck-pg/workspaces/ws-a/record-sync?protocol_version=2`;
    const rsPrep = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "transport_prepare",
      url: rsWsAUrl,
      method: "GET",
      recordSync: true,
    }, h.brokerContext);
    expect(rsPrep.status).toBe(200);
    const rsSigned = await callCapabilityBrokerResponse("/api/mcp/capabilities/nip98", {
      url: rsWsAUrl,
      method: "GET",
    }, h.brokerContext);
    const { token: rsAuth } = await rsSigned.json() as { token: string };
    const rsExec = await callCapabilityBrokerResponse("/api/mcp/wingman/flightdeck", {
      action: "record_sync_request",
      url: rsWsAUrl,
      method: "GET",
      headers: [["authorization", rsAuth], ["x-flightdeck-pg-app-npub", h.appNpub]],
      bodyBase64: null,
    }, h.brokerContext);
    expect(rsExec.status).toBe(200);
    expect(await rsExec.json()).toMatchObject({ protocol_version: 2, workspace: "ws-a" });
  });
});
