import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessManager } from "../../agents/process-manager";
import type { WingmanConfig } from "../../config";
import { CapabilityBroker } from "../../signing/capability-broker";
import {
  E1_REFUSE_ENCRYPTED_WORKSPACE,
  E1_REFUSE_HOST_MODE_OFF,
  E1_REFUSE_NATIVE_ACTIVE,
  E1_REFUSE_RESTRICTED_HOST,
  createWorkspaceE1Foundation,
  createWorkspaceE1Runtime,
} from "./workspace-e1-composition";
import { DeterministicE1ModelRunner } from "../../agent-chat/workspace-e1-deterministic-runner";
import { RestrictedPiE1ModelRunner } from "../../agent-chat/workspace-e1-executor";

const WS = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_WS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(nativeSessions: any[] = [], env: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "e1-composition-"));
  dirs.push(dataDir);
  const foundation = createWorkspaceE1Foundation(dataDir);
  const broker = new CapabilityBroker({
    getSession: () => null,
    botKeyStore: { getActiveKeyForUser: () => null, getActiveKeyForBotNpub: () => null },
    keyVault: { withKey: async () => { throw new Error("unused"); } },
    workspaceE1ProtectedState: foundation.protectedState,
  } as any);
  const stopped: string[] = [];
  const runtime = createWorkspaceE1Runtime({
    foundation, broker,
    botKeyStore: { getActiveKeyForBotNpub: () => null },
    keyVault: { withKey: async () => { throw new Error("unused"); } },
    getSession: () => null,
    getRuntimeContext: () => null,
    listNativeSessions: () => nativeSessions,
    listSubscriptions: () => [],
    stopNativeSession: async (id) => { stopped.push(id); },
    wingmanUrl: "http://127.0.0.1:1",
    env,
  });
  return { dataDir, foundation, broker, runtime, stopped };
}

describe("workspace E1 executor reasoner selection", () => {
  const subscription = { workspaceId: WS, managedByNpub: "npub1owner", botNpub: "npub1bot" } as any;
  const deps = (runtime: any) => runtime.subscriptionRuntime.deps;

  test("deterministic only with the exact value on the restricted host; no model config needed", () => {
    const { runtime } = setup([], { WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1", ENC_ISO_E1_REASONER: "deterministic-thread-fact-v1" });
    expect(deps(runtime).executorReady()).toBe(true);
    expect(deps(runtime).createModelRunner(subscription)).toBeInstanceOf(DeterministicE1ModelRunner);
  });

  test("unknown value, Pi tool policy alongside, or the normal host: executor unavailable and the runner refuses", async () => {
    const envs: Array<Record<string, string>> = [
      { WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1", ENC_ISO_E1_REASONER: "scripted-v1" },
      { WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1", ENC_ISO_E1_REASONER: "deterministic-thread-fact-v1", ENC_ISO_PI_TOOL_POLICY: "first_request_required" },
      { ENC_ISO_E1_REASONER: "deterministic-thread-fact-v1" },
    ];
    for (const env of envs) {
      const { runtime } = setup([], env);
      expect(deps(runtime).executorReady()).toBe(false);
      const runner = deps(runtime).createModelRunner(subscription);
      expect(runner).not.toBeInstanceOf(DeterministicE1ModelRunner);
      expect(runner).not.toBeInstanceOf(RestrictedPiE1ModelRunner);
      await expect(runner.runInference({} as any)).rejects.toMatchObject({ code: "unsupported_crypto_capability" });
    }
  });

  test("the restart-proof hold path is passed only on the isolated test runtime, and only to the deterministic runner", () => {
    const base = { WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1", ENC_ISO_E1_REASONER: "deterministic-thread-fact-v1" };
    const isolated = setup([], { ...base, WINGMAN_ISOLATED_TEST_RUNTIME: "1" });
    expect((deps(isolated.runtime).createModelRunner(subscription) as any).deps.holdPath).toBe(join(isolated.foundation.executorRoot, "deterministic-hold"));
    for (const env of [base, { ...base, WINGMAN_ISOLATED_TEST_RUNTIME: "true" }]) {
      const { runtime } = setup([], env);
      expect((deps(runtime).createModelRunner(subscription) as any).deps.holdPath).toBeUndefined();
    }
    const pi = setup([], { WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1", WINGMAN_ISOLATED_TEST_RUNTIME: "1" });
    expect((deps(pi.runtime).createModelRunner(subscription) as any).deps.holdPath).toBeUndefined();
  });

  test("absent: the restricted Pi runner as before (ready only with a model config)", () => {
    const { runtime } = setup([], { WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1" });
    expect(deps(runtime).executorReady()).toBe(false);
    expect(deps(runtime).createModelRunner(subscription)).toBeInstanceOf(RestrictedPiE1ModelRunner);
  });
});

describe("workspace E1 composition guards", () => {
  test("first mark stops native sessions bound to that workspace and refuses new or rebound ones", () => {
    const sessions = [
      { id: "codex-ws", status: "running", metadata: { flightdeckWorkspaceId: WS } },
      { id: "codex-other", status: "running", metadata: { flightdeckWorkspaceId: OTHER_WS } },
      { id: "old", status: "stopped", metadata: { flightdeckWorkspaceId: WS } },
    ];
    const { foundation, runtime, stopped } = setup(sessions);
    expect(runtime.refuseNativeSession(WS)).toBeNull();
    foundation.expectations.observeServerState(WS, { mode: "encrypted_active", policy_generation: 1 });
    expect(stopped).toEqual(["codex-ws"]);
    expect(runtime.refuseNativeSession(WS)).toBe(E1_REFUSE_ENCRYPTED_WORKSPACE);
    expect(runtime.refuseNativeSession(OTHER_WS)).toBeNull();
  });

  test("ProcessManager refuses create, rebind and warm-restart rehydrate for encrypted workspaces", async () => {
    const { foundation, runtime } = setup();
    foundation.expectations.observeServerState(WS, { mode: "encrypted_active", policy_generation: 1 });
    const manager = new ProcessManager({
      allowedHosts: "localhost,127.0.0.1",
      agents: { codex: { label: "Codex", command: ({ port }: { port: number }) => ["agentapi", "--port", String(port), "--", "codex"] } },
    } as unknown as WingmanConfig, { refuseWorkspaceSession: (ws) => runtime.refuseNativeSession(ws) });
    await expect(manager.createSession("codex", "/tmp", "x", null, undefined, "npub1owner", { flightdeckWorkspaceId: WS } as any)).rejects.toThrow(E1_REFUSE_ENCRYPTED_WORKSPACE);
    expect(manager.rehydrateSession({
      id: "revived", agent: "codex", port: 3790, name: "r", startedAt: new Date().toISOString(), workingDirectory: "/tmp",
      metadata: { AGENT: true, flightdeckWorkspaceId: WS } as any,
    })).toBeNull();
    const plain = manager.rehydrateSession({
      id: "plain", agent: "codex", port: 3791, name: "p", startedAt: new Date().toISOString(), workingDirectory: "/tmp",
      metadata: { AGENT: true, flightdeckWorkspaceId: OTHER_WS } as any,
    });
    expect(plain?.id).toBe("plain");
    expect(() => manager.updateSessionMetadata("plain", { flightdeckWorkspaceId: WS } as any)).toThrow(E1_REFUSE_ENCRYPTED_WORKSPACE);
  });

  test("M4 default OFF: no E1 key install/restore/launch; native sessions keep standard behaviour", async () => {
    const { runtime } = setup([], {});
    expect(runtime.restrictedHost).toBe(false);
    expect(runtime.refuseNativeSession(OTHER_WS)).toBeNull();
    for (const op of ["install-grant", "apply-policy", "restore"]) {
      const url = new URL(`http://127.0.0.1/api/workspace-encryption/control/${op}`);
      const res = await runtime.controlPlane.handle(new Request(url.toString(), { method: "POST", body: JSON.stringify({ botNpub: "npub1x", workspaceId: WS }) }), url, "POST", { ownerNpub: "npub1owner", via: "owner" });
      expect(res?.status).toBe(409);
      expect(((await res!.json()) as any).code).toBe(E1_REFUSE_HOST_MODE_OFF);
    }
  });

  test("M4 restricted host ON: every native session is refused from boot, in any workspace (race regression)", async () => {
    const natives: any[] = [];
    const { runtime } = setup(natives, { WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1" });
    expect(runtime.refuseNativeSession("")).toBe(E1_REFUSE_RESTRICTED_HOST);
    expect(runtime.refuseNativeSession(OTHER_WS)).toBe(E1_REFUSE_RESTRICTED_HOST);
    const manager = new ProcessManager({
      allowedHosts: "localhost,127.0.0.1",
      agents: { codex: { label: "Codex", command: ({ port }: { port: number }) => ["agentapi", "--port", String(port), "--", "codex"] } },
    } as unknown as WingmanConfig, { refuseWorkspaceSession: (ws) => runtime.refuseNativeSession(ws) });
    // A native session for an unrelated workspace cannot start after (or while) E1 keys exist.
    await expect(manager.createSession("codex", "/tmp", "x", null, undefined, "npub1owner", { flightdeckWorkspaceId: OTHER_WS } as any)).rejects.toThrow(E1_REFUSE_RESTRICTED_HOST);
    await expect(manager.createSession("codex", "/tmp", "x", null, undefined, "npub1owner")).rejects.toThrow(E1_REFUSE_RESTRICTED_HOST);
    expect(manager.rehydrateSession({ id: "warm", agent: "codex", port: 3792, name: "w", startedAt: new Date().toISOString(), workingDirectory: "/tmp" })).toBeNull();
    // Install is still refused if a native session is somehow present (e.g. adopted before the flag).
    natives.push({ id: "pre-existing", status: "running", metadata: {} });
    const url = new URL("http://127.0.0.1/api/workspace-encryption/control/install-grant");
    const res = await runtime.controlPlane.handle(new Request(url.toString(), { method: "POST", body: JSON.stringify({ botNpub: "npub1x", workspaceId: WS }) }), url, "POST", { ownerNpub: "npub1owner", via: "owner" });
    expect(((await res!.json()) as any).code).toBe(E1_REFUSE_NATIVE_ACTIVE);
  });

  test("L2: boot sweep removes only this instance's executor dirs", () => {
    const shared = mkdtempSync(join(tmpdir(), "wingman-e1-pi-foreign-"));
    dirs.push(shared);
    const { foundation } = setup();
    expect(foundation.executorRoot.startsWith(tmpdir()) || foundation.executorRoot.includes("e1-composition-")).toBe(true);
    expect((statSync(foundation.executorRoot).mode & 0o777)).toBe(0o700);
    const stale = join(foundation.executorRoot, "wingman-e1-pi-stale");
    mkdirSync(stale, { mode: 0o700 });
    createWorkspaceE1Foundation(join(foundation.executorRoot, ".."));
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(shared)).toBe(true);
  });
});

describe("composition invite subscription binding", () => {
  // Vendored wm-e1-invite vector: origin https://tower.example, workspace 0f8e4c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b.
  const vector = JSON.parse(require("node:fs").readFileSync(join(import.meta.dir, "../../signing/__fixtures__/e1-invite-token-v1.json"), "utf8"));
  const OWNER = "npub1owner";
  const BOT = "npub1bot";
  const VECTOR_WS = vector.token.workspace_id as string;
  const record = (id: string, managedByNpub: string) => ({
    subscriptionId: id, workspaceId: VECTOR_WS, botNpub: BOT, managedByNpub, backendBaseUrl: "https://tower.example",
    lifecycleStatus: "active", sourceAppNpub: OWNER,
  }) as any;

  function inviteSetup(subscriptions: any[]) {
    const dataDir = mkdtempSync(join(tmpdir(), "e1-composition-invite-"));
    dirs.push(dataDir);
    const foundation = createWorkspaceE1Foundation(dataDir);
    const botRecord = { id: "k", userNpub: OWNER, botNpub: BOT, botPubkeyHex: "b".repeat(64) } as any;
    const broker = new CapabilityBroker({
      getSession: () => null,
      botKeyStore: { getActiveKeyForUser: () => botRecord, getActiveKeyForBotNpub: () => botRecord },
      keyVault: { withKey: async () => { throw new Error("must not sign before subscription binding"); } },
      workspaceE1ProtectedState: foundation.protectedState,
    } as any);
    const runtime = createWorkspaceE1Runtime({
      foundation, broker,
      botKeyStore: { getActiveKeyForBotNpub: () => botRecord },
      keyVault: { withKey: async () => { throw new Error("must not sign before subscription binding"); } },
      getSession: () => null,
      getRuntimeContext: () => ({ backendBaseUrl: "https://tower.example", appNpub: OWNER, botIdentity: {} as any }),
      listNativeSessions: () => [],
      listSubscriptions: () => subscriptions,
      stopNativeSession: async () => {},
      wingmanUrl: "http://127.0.0.1:1",
      env: { WINGMAN_E1_RESTRICTED_EXECUTOR_HOST: "1" },
    });
    return { foundation, runtime };
  }
  const accept = async (runtime: ReturnType<typeof inviteSetup>["runtime"]) => {
    const url = new URL("http://127.0.0.1/api/workspace-encryption/control/accept-invite");
    const res = await runtime.controlPlane.handle(new Request(url.toString(), { method: "POST", body: JSON.stringify({ botNpub: BOT, inviteToken: vector.encoded }) }), url, "POST", { ownerNpub: OWNER, via: "delegated" });
    return ((await res!.json()) as any).code;
  };

  test("a subscription managed by another owner is never used", async () => {
    const { foundation, runtime } = inviteSetup([record("sub-foreign", "npub1someoneelse")]);
    expect(await accept(runtime)).toBe("invite_subscription_not_found");
    expect(foundation.expectations.isEncryptedExpected(VECTOR_WS)).toBe(false);
  });

  test("more than one matching subscription is refused as ambiguous", async () => {
    const { foundation, runtime } = inviteSetup([record("sub-a", OWNER), record("sub-b", OWNER)]);
    expect(await accept(runtime)).toBe("invite_subscription_ambiguous");
    expect(foundation.expectations.isEncryptedExpected(VECTOR_WS)).toBe(false);
  });

  test("inactive subscriptions do not count", async () => {
    const { runtime } = inviteSetup([{ ...record("sub-old", OWNER), lifecycleStatus: "retired" }]);
    expect(await accept(runtime)).toBe("invite_subscription_not_found");
  });
});
