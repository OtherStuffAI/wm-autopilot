import { createAppDataBindingAuthorizer } from "./app-data-binding";
import { nip19, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SessionSnapshot } from "../agents/process-manager";
import { CapabilityBroker, type PersistedCapabilityRecord, type WalletConstraint } from "./capability-broker";
import type { AgentSigningMode } from "./agent-signing-policy";
import { SessionCapabilityIssuer } from "./session-capability-issuer";
import { FileSigningPolicyStore, SigningPolicyRegistry } from "./signing-policy-registry";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("SessionCapabilityIssuer", () => {
  test("uses the currently selected signing mode for new capability issuance", async () => {
    const root = mkdtempSync(join(tmpdir(), "wingman-session-capability-issuer-"));
    roots.push(root);
    let mode: AgentSigningMode = "standard-agent";
    let walletGrant: WalletConstraint | undefined;
    let saved: PersistedCapabilityRecord[] = [];
    const ownerNpub = "npub1owner";
    const secret = generateSecretKey();
    const botPubkeyHex = getPublicKey(secret);
    const botRecord = {
      id: "fixture-bot-record", displayName: "Fixture", encryptedToUser: "fixture", encryptedEscrow: "fixture", escrowUuid: "fixture", isActive: 1 as const, createdAt: "2026-01-01", updatedAt: "2026-01-01",
      userNpub: ownerNpub,
      botNpub: nip19.npubEncode(botPubkeyHex),
      botPubkeyHex,
    };
    const sessions = new Map<string, SessionSnapshot>([
      ["session-a", { id: "session-a", agent: "codex", port: 3700, name: "A", status: "running", startedAt: new Date().toISOString(), npub: ownerNpub, command: [], workingDirectory: "/tmp", logs: [] }],
      ["session-b", { id: "session-b", agent: "codex", port: 3701, name: "B", status: "running", startedAt: new Date().toISOString(), npub: ownerNpub, command: [], workingDirectory: "/tmp", logs: [] }],
    ]);
    const manager = {
      getSession: (sessionId: string) => sessions.get(sessionId),
      bindSessionCapabilityIdentity: (sessionId: string, botNpub: string, profileId: string) => {
        const session = sessions.get(sessionId);
        if (!session) return null;
        const metadata = { ...(session.metadata as Record<string, unknown> | undefined), agentProfileId: profileId, agentChatBotNpub: botNpub };
        const next = { ...session, metadata } as SessionSnapshot;
        sessions.set(sessionId, next);
        return next;
      },
    };
    const registry = new SigningPolicyRegistry(new FileSigningPolicyStore(join(root, "policies.json")), {
      forgejoCompletionUrl: "https://tower.example/api/v4/git/oidc/authorize/complete",
    });
    const broker = new CapabilityBroker({
      authorizeAppDataBinding: createAppDataBindingAuthorizer(registry),
      stateStore: { load: () => [], save: records => { saved = structuredClone(records); } },
      botKeyStore: {
        getActiveKeyForUser: () => botRecord,
        getActiveKeyForBotNpub: (botNpub) => botNpub === botRecord.botNpub ? botRecord : null,
      },
      keyVault: { withKey: async (_record, operation) => operation(secret) },
      getSession: (sessionId) => sessions.get(sessionId),
    });
    const issuer = new SessionCapabilityIssuer({
      broker,
      getWalletPolicy: npub => { expect(npub).toBe(botRecord.botNpub); return walletGrant; },
      registry,
      getManager: () => manager,
      sharedAgentDispatch: false,
      adminNpub: null,
      towerUrl: "https://tower.example",
      autopilotUrl: "https://autopilot.example",
      getSigningMode: () => mode,
      listProfiles: () => [{ agentId: "builder", botNpub: botRecord.botNpub, enabled: true }],
      getDefaultProfile: () => ({ agentId: "builder", botNpub: botRecord.botNpub, enabled: true }),
      getActiveByBotNpub: (botNpub) => botNpub === botRecord.botNpub ? botRecord : null,
      ensureProvisioned: () => {},
      listTowerUrls: () => [],
    });

    issuer.issue({ sessionId: "session-a", ownerNpub });
    expect(saved[0]?.policy.operations).not.toContain("wallet.read");
    expect(saved[0]?.policy.operations).not.toContain("wallet.spend");
    walletGrant = { readMethods: ["get_balance"], spendMethods: ["pay_invoice"], maxSpendMsats: 1000, maxTotalSpendMsats: 2000 };
    mode = "full-agent";
    issuer.issue({ sessionId: "session-b", ownerNpub });

    expect(saved.find(record => record.sessionId === "session-b")?.policy.wallet).toEqual(walletGrant);
    expect(saved.find(record => record.sessionId === "session-b")?.policy.operations).toContain("wallet.read");
    expect(saved.find(record => record.sessionId === "session-b")?.policy.operations).toContain("wallet.spend");

    const legacySession={...sessions.get("session-b")!,id:"legacy-completed",metadata:{role:"completed-turn"}} as SessionSnapshot;
    sessions.set(legacySession.id,legacySession);
    issuer.issue({sessionId:legacySession.id,ownerNpub});
    const legacyPolicy=saved.find(record=>record.sessionId===legacySession.id)!.policy;
    expect(legacyPolicy).toEqual(saved.find(record=>record.sessionId==="session-b")!.policy);
    expect(legacyPolicy.operations).toContain("nip98.sign");
    expect(legacyPolicy.wallet).toEqual(walletGrant);
    const unrelatedSession={...legacySession,id:"other-client",metadata:{role:"other-app",nativeProjectTools:true}} as SessionSnapshot;
    sessions.set(unrelatedSession.id,unrelatedSession);
    issuer.issue({sessionId:unrelatedSession.id,ownerNpub});
    expect(saved.find(record=>record.sessionId===unrelatedSession.id)!.policy).toEqual(legacyPolicy);

    const projectSession={...sessions.get("session-a")!,id:"project-session",metadata:{role:"completed-turn",nativeProjectTools:true}} as SessionSnapshot;
    sessions.set(projectSession.id,projectSession);
    issuer.issue({sessionId:projectSession.id,ownerNpub});
    const narrow=saved.find(record=>record.sessionId===projectSession.id)!;
    expect(narrow.policy.operations).toEqual(["identity.read","capability.refresh"]);
    expect(narrow.policy.nip98).toBeUndefined();
    expect(narrow.policy.wallet).toBeUndefined();
    expect(narrow.policy.nostr).toBeUndefined();

    // Issuance consumes operator-owned policies, never caller-supplied data-app metadata.
    mode = "standard-agent";
    const workspaceId = "2e5caefd-dd65-45d2-b747-ee874e8e5fc9";
    const binding = { workspaceId, appNpub: nip19.npubEncode("12".repeat(32)), origin: "https://tower.example" };
    const dataSession = { ...sessions.get("session-a")!, id: "data-session", metadata: { flightdeckWorkspaceId: workspaceId,
      appDataBindings: [binding] } } as unknown as SessionSnapshot;
    sessions.set(dataSession.id, dataSession);
    issuer.issue({ sessionId: dataSession.id, ownerNpub });
    expect(saved.find(record => record.sessionId === dataSession.id)!.policy.nip98!.targets!
      .some(target => target.pathPrefixes.some(path => path.startsWith("/api/v5")))).toBe(false);
    registry.create({ id: "app-data", name: "Approved data app", description: "Explicit data namespace", enabled: true,
      operations: ["nip98.sign"], eventKinds: [27_235], nostrKindRules: [], nip98Targets: [], appDataBindings: [binding],
      assignments: { profileIds: ["builder"], workspaceIds: [workspaceId] } }, ownerNpub);
    const dataCapability = issuer.reissue(dataSession.id);
    const issuedData = saved.find(record => record.sessionId === dataSession.id && !record.revokedAt)
      ?? saved.filter(record => record.sessionId === dataSession.id).at(-1)!;
    expect(issuedData.policy.nip98!.targets).toContainEqual({ origin: binding.origin,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      pathPrefixes: [`/api/v5/workspaces/${workspaceId}/apps/${binding.appNpub}`],
      requireBodyHashMethods: ["POST", "PUT", "PATCH", "DELETE"] });

    const dataUrl = `https://tower.example/api/v5/workspaces/${workspaceId}/apps/${binding.appNpub}/records`;
    const sign = async (url: string) => {
      const endpoint = new URL("http://localhost/api/mcp/capabilities/nip98");
      return (await broker.handle(new Request(endpoint, { method: "POST", headers: {
        authorization: `Bearer ${dataCapability.token}`, "content-type": "application/json",
        "x-wingman-capability-nonce": crypto.randomUUID(),
      }, body: JSON.stringify({ sessionId: dataSession.id, url, method: "GET" }) }), endpoint, "POST"))!;
    };
    const signedResponse = await sign(dataUrl);
    expect(signedResponse.status).toBe(200);
    const signed = await signedResponse.json();
    const event = JSON.parse(Buffer.from(signed.token.slice(6), "base64").toString());
    expect(verifyEvent(event)).toBe(true);
    expect(event.pubkey).toBe(botPubkeyHex);
    expect((await sign(dataUrl.replace(binding.appNpub, nip19.npubEncode("34".repeat(32))))).status).toBe(403);

    registry.setEnabled("app-data", false, ownerNpub);
    expect((await sign(dataUrl)).status).toBe(403);
    registry.setEnabled("app-data", true, ownerNpub);
    expect((await sign(dataUrl)).status).toBe(200);
    const approval = registry.get("app-data")!;
    registry.update("app-data", { ...approval, appDataBindings: [{ ...binding, appNpub: nip19.npubEncode("34".repeat(32)) }] }, ownerNpub);
    expect((await sign(dataUrl)).status).toBe(403);
    registry.update("app-data", approval, ownerNpub);
    expect((await sign(dataUrl)).status).toBe(200);
    sessions.get(dataSession.id)!.metadata!.flightdeckWorkspaceId = crypto.randomUUID();
    expect((await sign(dataUrl)).status).toBe(403);

    expect(broker.listActiveCapabilities().filter(c=>["session-a","session-b"].includes(c.sessionId)).map((capability) => ({
      sessionId: capability.sessionId,
      policyMode: capability.policyMode,
    }))).toEqual([
      { sessionId: "session-a", policyMode: "standard-agent" },
      { sessionId: "session-b", policyMode: "full-agent" },
    ]);
  });
});
