import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionSnapshot } from "../../agents/process-manager";
import type { BotKeyRecord } from "../../identity/bot-key-store";
import { readE1PiModelConfig, resolveE1PiBinaries } from "../../agents/pi-e1/restricted-pi-runtime.ts";
import { E1ExecutorRegistry, RestrictedPiE1ModelRunner, sweepStaleE1PiAgentDirs } from "../../agent-chat/workspace-e1-executor";
import { DeterministicE1ModelRunner, E1_DETERMINISTIC_HOLD_FILE, parseE1Reasoner, UNAVAILABLE_E1_MODEL_RUNNER } from "../../agent-chat/workspace-e1-deterministic-runner";
import { WorkspaceE1ExecutionStore } from "../../agent-chat/workspace-e1-execution-store";
import { WorkspaceE1ExpectationStore } from "../../agent-chat/workspace-e1-expectation-store";
import { WorkspaceE1PendingInviteStore } from "../../agent-chat/workspace-e1-pending-invite-store";
import type { WorkspaceSubscriptionRecord } from "../../agent-chat/types";
import type { E1TrustedSubscription } from "../../signing/workspace-e1-invite-acceptance";
import type { E1TowerContext } from "../../agent-chat/workspace-e1-nstack-client";
import { WorkspaceE1SubscriptionRuntime } from "../../agent-chat/workspace-e1-subscription-runtime";
import { createWorkspaceE1ToolGateway } from "../../flightdeck-pg/workspace-e1-tool-gateway";
import type { CapabilityBroker } from "../../signing/capability-broker";
import { WorkspaceE1ControlPlane } from "../../signing/workspace-e1-control-plane";
import { createFileProtectedStatePersistence, type WorkspaceE1ProtectedStatePersistence } from "../../signing/workspace-e1-protected-state";

/**
 * Boot composition for encrypted (E1) workspaces. Phase one runs before the capability broker so
 * executor sessions resolve for capability issuance and protected custody state can be passed to
 * the broker; phase two wires the control plane, tool gateway, subscription runtime, host gates and
 * boot restore once the broker, subscriptions and ProcessManager exist.
 */

const DEFAULT_PI_ACP_CLI = fileURLToPath(new URL("../../../node_modules/.bin/pi-acp", import.meta.url));
export const E1_REFUSE_ENCRYPTED_WORKSPACE = "encrypted_workspace_requires_restricted_executor";
export const E1_REFUSE_RESTRICTED_HOST = "e1_restricted_executor_host";
export const E1_REFUSE_HOST_MODE_OFF = "e1_restricted_executor_host_mode_off";
export const E1_REFUSE_NATIVE_ACTIVE = "e1_native_sessions_active";
/** Trusted instance flag (default OFF): this instance runs restricted E1 executors only. */
export const E1_RESTRICTED_HOST_ENV = "WINGMAN_E1_RESTRICTED_EXECUTOR_HOST";

export interface WorkspaceE1Foundation {
  expectations: WorkspaceE1ExpectationStore;
  pendingInvites: WorkspaceE1PendingInviteStore;
  executionStore: WorkspaceE1ExecutionStore;
  executors: E1ExecutorRegistry;
  protectedState: WorkspaceE1ProtectedStatePersistence;
  executorRoot: string;
}

export function createWorkspaceE1Foundation(dataDir: string): WorkspaceE1Foundation {
  const dbPath = join(dataDir, "workspace-e1.db");
  const executorRoot = join(dataDir, "workspace-e1-executor");
  mkdirSync(executorRoot, { recursive: true, mode: 0o700 });
  chmodSync(executorRoot, 0o700);
  sweepStaleE1PiAgentDirs(executorRoot);
  return {
    expectations: new WorkspaceE1ExpectationStore(dbPath),
    pendingInvites: new WorkspaceE1PendingInviteStore(dbPath),
    executionStore: new WorkspaceE1ExecutionStore(dbPath),
    executors: new E1ExecutorRegistry(),
    protectedState: createFileProtectedStatePersistence(join(dataDir, "workspace-e1-state")),
    executorRoot,
  };
}

function isActiveNative(session: SessionSnapshot): boolean {
  return session.status !== "stopped" && session.status !== "error";
}

export function createWorkspaceE1Runtime(input: {
  foundation: WorkspaceE1Foundation;
  broker: CapabilityBroker;
  botKeyStore: { getActiveKeyForBotNpub(botNpub: string): BotKeyRecord | null };
  keyVault: { withKey<T>(record: BotKeyRecord, operation: (secretKey: Uint8Array) => T | Promise<T>): Promise<T> };
  getSession: (sessionId: string) => SessionSnapshot | null;
  getRuntimeContext: (subscriptionId: string) => E1TowerContext | null;
  /** Native ProcessManager sessions (never executors); resolved lazily because ProcessManager boots later. */
  listNativeSessions: () => SessionSnapshot[];
  /** Existing Flight Deck subscription records (invite origin binding uses only these transports). */
  listSubscriptions: () => WorkspaceSubscriptionRecord[];
  stopNativeSession: (sessionId: string) => Promise<unknown>;
  wingmanUrl: string;
  env?: Record<string, string | undefined>;
}) {
  const env = input.env ?? process.env;
  const { foundation, broker } = input;
  const withBotKey = async <T>(botNpub: string, fn: (secretKey: Uint8Array) => Promise<T>): Promise<T> => {
    const record = input.botKeyStore.getActiveKeyForBotNpub(botNpub);
    if (!record) throw new Error("No active key exists for this bot identity");
    return await input.keyVault.withKey(record, fn);
  };
  // First pilot: E1 keys exist only on an instance explicitly configured as a restricted-executor host.
  // With the flag ON, every native session is refused from boot; with it OFF (default), no E1 key is
  // installed, restored or used. A lock never lifts the fence (it is configuration, not custody state).
  const restrictedHost = env[E1_RESTRICTED_HOST_ENV] === "1";
  const isolatedHostRefusal = () => {
    if (!restrictedHost) return E1_REFUSE_HOST_MODE_OFF;
    return input.listNativeSessions().some(isActiveNative) ? E1_REFUSE_NATIVE_ACTIVE : null;
  };
  const stopNativeSessionsForWorkspace = (workspaceId: string) => {
    for (const session of input.listNativeSessions()) {
      if (isActiveNative(session) && session.metadata?.flightdeckWorkspaceId === workspaceId) {
        void input.stopNativeSession(session.id).catch(() => undefined);
      }
    }
  };
  foundation.expectations.setFirstMarkListener(stopNativeSessionsForWorkspace);

  const findTrustedSubscriptions = (query: { ownerNpub: string; botNpub: string; workspaceId: string }): E1TrustedSubscription[] =>
    input.listSubscriptions()
      .filter((record) => (record.lifecycleStatus ?? "active") === "active" && record.workspaceId === query.workspaceId
        && record.botNpub === query.botNpub && record.managedByNpub === query.ownerNpub)
      .flatMap((record) => {
        const context = input.getRuntimeContext(record.subscriptionId);
        return context ? [{ backendBaseUrl: record.backendBaseUrl, context }] : [];
      });
  const controlPlane = new WorkspaceE1ControlPlane({
    custody: broker.workspaceE1Custody,
    expectations: foundation.expectations,
    botKeyStore: input.botKeyStore,
    keyVault: input.keyVault,
    onWorkspaceMarked: stopNativeSessionsForWorkspace,
    isolatedHostRefusal,
    invites: { pendingInvites: foundation.pendingInvites, findTrustedSubscriptions },
  });
  const toolGateway = createWorkspaceE1ToolGateway({
    custody: broker.workspaceE1Custody,
    isRegisteredExecutor: (sessionId) => foundation.executors.has(sessionId),
    getSession: input.getSession,
    getRuntimeContext: input.getRuntimeContext,
    recordToolResult: (sessionId, action, status) => foundation.executors.recordToolResult(sessionId, action, status),
  });
  const subscriptionRuntime = new WorkspaceE1SubscriptionRuntime({
    expectations: foundation.expectations,
    store: foundation.executionStore,
    custody: broker.workspaceE1Custody,
    withBotSecretKey: (subscription, fn) => withBotKey(subscription.botNpub, fn),
    pendingInvites: foundation.pendingInvites,
    custodyInstallAllowed: () => isolatedHostRefusal() === null,
    executorReady: () => {
      if (isolatedHostRefusal()) return false;
      // Isolated qualification only: the deterministic reasoner (no model) or an unavailable reasoner configuration.
      const reasoner = parseE1Reasoner(env, restrictedHost);
      if (reasoner !== "pi") return reasoner === "deterministic";
      try {
        return readE1PiModelConfig(env) !== null && Boolean(resolveE1PiBinaries(env));
      } catch {
        return false;
      }
    },
    createModelRunner: (subscription) => {
      const reasoner = parseE1Reasoner(env, restrictedHost);
      if (reasoner === "unavailable") return UNAVAILABLE_E1_MODEL_RUNNER;
      if (reasoner === "deterministic") {
        return new DeterministicE1ModelRunner({
          registry: foundation.executors,
          subscription,
          wingmanUrl: input.wingmanUrl,
          // Restart-proof fixture only on the isolated test runtime (the harness owns the private executor tmpfs).
          ...(env.WINGMAN_ISOLATED_TEST_RUNTIME === "1" ? { holdPath: join(foundation.executorRoot, E1_DETERMINISTIC_HOLD_FILE) } : {}),
          issueCapability: (request) => broker.issueSessionCapability(request),
          revokeCapability: (sessionId) => { broker.revokeSession(sessionId); },
        });
      }
      return new RestrictedPiE1ModelRunner({
        registry: foundation.executors,
        subscription,
        resolveModel: () => readE1PiModelConfig(env),
        resolveBinaries: () => resolveE1PiBinaries(env),
        piAcpCli: DEFAULT_PI_ACP_CLI,
        wingmanUrl: input.wingmanUrl,
        agentDirRoot: foundation.executorRoot,
        issueCapability: (request) => broker.issueSessionCapability(request),
        revokeCapability: (sessionId) => { broker.revokeSession(sessionId); },
      });
    },
  });

  /** Restricted host: all native sessions refused. Normal mode: only encrypted workspaces are refused. */
  const refuseNativeSession = (workspaceId: string): string | null => {
    if (restrictedHost) return E1_REFUSE_RESTRICTED_HOST;
    if (workspaceId && foundation.expectations.isEncryptedExpected(workspaceId)) return E1_REFUSE_ENCRYPTED_WORKSPACE;
    return null;
  };

  /** Boot restore of persisted custody (floored at verified pins); logs opaque outcomes only. */
  const restoreCustodyAtBoot = async () => {
    for (const result of await controlPlane.restoreAllPersisted()) {
      if (!result.ok) console.warn(`[workspace-e1] boot restore workspace=${result.workspaceUuid} refused: ${result.code}`);
    }
  };

  return { controlPlane, toolGateway, subscriptionRuntime, refuseNativeSession, restoreCustodyAtBoot, restrictedHost };
}
