import { randomUUID } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SessionSnapshot } from "../agents/process-manager";
import type { AgentAdapter, AdapterSessionContext } from "../agents/agent-adapter";
import { AcpAdapter } from "../agents/acp-adapter";
import { E1_ERROR_CODES, E1Error } from "../crypto/workspace-e1.ts";
import type { DecodedE1Payload } from "../crypto/e1-private-payloads.ts";
import { E1_PI_TOOLS } from "../agents/pi-e1/e1-pi-tool-contract.ts";
import { E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED } from "../agents/pi-e1/restricted-pi-launcher.ts";
import { newE1TurnNonce, verifyE1TurnEvidence } from "../agents/pi-e1/e1-turn-evidence.ts";
import {
  buildE1PiAcpEnv,
  prepareE1PiAgentDir,
  type E1PiBinaries,
  type E1PiModelConfig,
} from "../agents/pi-e1/restricted-pi-runtime.ts";
import type { SessionCapabilityPolicy } from "../signing/capability-broker";
import { buildFlightDeckSessionMetadata } from "./flightdeck-session-metadata";
import type { WorkspaceSubscriptionRecord } from "./types";
import type { WorkspaceE1ModelRunner } from "./workspace-e1-dispatch";

/**
 * Ephemeral restricted-Pi executor for encrypted (E1) instructions (ENC-04 F1/F5/F6).
 *
 * The executor session is never registered with ProcessManager, so no transcript reaches
 * MessageStore, prompt queues, archives, turn journals or dashboard broadcasts. Decrypted content
 * lives only in the adapter's in-memory transcript for the duration of one turn. Management sees
 * opaque status (ids, workspace, state, timestamps) through the registry.
 */

export const E1_EXECUTOR_SESSION_CLASS = "flightdeck_e1_executor";
const DEFAULT_TIMEOUT_MS = 180_000;
const AGENT_DIR_PREFIX = "wingman-e1-pi-";
/** The single E1 tool that `first_request_required` forces (same tool as the extension's FORCED_TOOL). */
const REQUIRED_TOOL_ACTION = E1_PI_TOOLS[0].action;

/** Read-only capability: the executor only proves its session identity to the typed MCP route. */
export const E1_EXECUTOR_CAPABILITY_POLICY: SessionCapabilityPolicy = Object.freeze({
  mode: "none",
  operations: ["identity.read"],
  maxCallsPerMinute: 60,
}) as SessionCapabilityPolicy;

export interface E1ExecutorStatus {
  sessionId: string;
  workspaceId: string;
  instructionWorkspaceRecord: string;
  state: "starting" | "running" | "stopping";
  startedAt: string;
}

export function isE1ExecutorSession(session: Pick<SessionSnapshot, "metadata"> | null | undefined): boolean {
  return (session?.metadata as Record<string, unknown> | undefined)?.sessionClass === E1_EXECUTOR_SESSION_CLASS;
}

export class E1ExecutorRegistry {
  private readonly sessions = new Map<string, { snapshot: SessionSnapshot; status: E1ExecutorStatus; succeededActions: Set<string> }>();

  register(snapshot: SessionSnapshot, status: E1ExecutorStatus): void {
    this.sessions.set(snapshot.id, { snapshot, status, succeededActions: new Set() });
  }

  /** Server-side tool evidence from the encrypted tool gateway (action and HTTP status only; no content). */
  recordToolResult(sessionId: string, action: string, status: number): void {
    if (status >= 200 && status < 300) this.sessions.get(sessionId)?.succeededActions.add(action);
  }

  hasSucceededToolCall(sessionId: string, action: string): boolean {
    return this.sessions.get(sessionId)?.succeededActions.has(action) ?? false;
  }

  get(sessionId: string): SessionSnapshot | null {
    return this.sessions.get(sessionId)?.snapshot ?? null;
  }

  has(sessionId: string | null | undefined): boolean {
    return typeof sessionId === "string" && this.sessions.has(sessionId);
  }

  setState(sessionId: string, state: E1ExecutorStatus["state"]): void {
    const entry = this.sessions.get(sessionId);
    if (entry) entry.status = { ...entry.status, state };
  }

  unregister(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  listStatus(): E1ExecutorStatus[] {
    return [...this.sessions.values()].map((entry) => ({ ...entry.status }));
  }
}

/**
 * Removes agent dirs left by a crashed or restarted process under this instance's own executor root
 * (never a shared tmp glob); executor turns never survive restart.
 */
export function sweepStaleE1PiAgentDirs(root: string, olderThanMs = 0, now = Date.now()): number {
  let removed = 0;
  for (const name of readdirSync(root)) {
    if (!name.startsWith(AGENT_DIR_PREFIX)) continue;
    const path = join(root, name);
    try {
      if (olderThanMs > 0 && now - statSync(path).mtimeMs < olderThanMs) continue;
      rmSync(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Already removed or not ours to inspect.
    }
  }
  return removed;
}

/** Builds the model prompt; it never starts with "/" so pi-acp cannot treat it as a slash command. */
export function buildE1ExecutorPrompt(decoded: DecodedE1Payload, authorPubkey: string): string {
  const fields = decoded.family === "message"
    ? { body: decoded.payload.body, thread_title: decoded.payload.thread_title }
    : decoded.family === "task"
      ? { title: decoded.payload.title, description: decoded.payload.description, priority: decoded.payload.priority }
      : { title: decoded.payload.title, body: decoded.payload.body };
  return [
    "Encrypted Flight Deck request (decrypted locally; do not repeat secrets or identifiers unnecessarily).",
    `Record family: ${decoded.family}. Author pubkey: ${authorPubkey}.`,
    "Reply with the final answer text only. Use the flightdeck_* tools only if you need more context from this workspace.",
    "",
    JSON.stringify(fields, null, 2),
  ].join("\n");
}

export interface RestrictedPiE1ModelRunnerDeps {
  registry: E1ExecutorRegistry;
  subscription: WorkspaceSubscriptionRecord;
  resolveModel: () => E1PiModelConfig | null;
  resolveBinaries: () => E1PiBinaries;
  piAcpCli: string;
  wingmanUrl: string;
  issueCapability: (input: { sessionId: string; ownerNpub: string; botNpub: string; workspaceId: string; policy: SessionCapabilityPolicy; ttlMs: number }) => { token: string };
  revokeCapability: (sessionId: string) => void;
  timeoutMs?: number;
  /** Instance-owned 0700 parent for private agent dirs (swept only by this instance). */
  agentDirRoot?: string;
  /** Test seam for the ACP adapter; production uses the real AcpAdapter over pi-acp. */
  createAdapter?: (context: AdapterSessionContext, env: Record<string, string>, command: string) => AgentAdapter;
}

export class RestrictedPiE1ModelRunner implements WorkspaceE1ModelRunner {
  constructor(private readonly deps: RestrictedPiE1ModelRunnerDeps) {}

  async runInference(input: Parameters<WorkspaceE1ModelRunner["runInference"]>[0]): ReturnType<WorkspaceE1ModelRunner["runInference"]> {
    const model = this.deps.resolveModel();
    if (!model) {
      throw new E1Error(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, "Restricted Pi executor has no configured local model", 409);
    }
    const binaries = this.deps.resolveBinaries();
    const subscription = this.deps.subscription;
    const ownerNpub = subscription.managedByNpub?.trim();
    const botNpub = subscription.botNpub?.trim();
    if (!ownerNpub || !botNpub || subscription.workspaceId !== input.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Executor subscription does not match the instruction workspace", 409);
    }

    const sessionId = `e1-exec-${randomUUID()}`;
    const agentDir = prepareE1PiAgentDir(model, this.deps.agentDirRoot);
    const startedAt = new Date().toISOString();
    const snapshot = {
      id: sessionId,
      agent: "pi",
      port: 0,
      name: "Encrypted executor",
      status: "running",
      startedAt,
      command: [],
      workingDirectory: agentDir.dir,
      logs: [],
      npub: ownerNpub,
      metadata: {
        AGENT: true,
        role: "agent-chat",
        sessionClass: E1_EXECUTOR_SESSION_CLASS,
        encryptedWorkspace: true,
        workspaceEncryptionMode: "encrypted_active",
        agentChatBotNpub: botNpub,
        ...(input.instruction_uuid ? { e1InstructionUuid: input.instruction_uuid } : {}),
        ...(input.execution_id ? { e1ExecutionId: input.execution_id } : {}),
        ...buildFlightDeckSessionMetadata(subscription, botNpub, {
          channelId: input.channel_uuid,
          threadId: input.thread_uuid || null,
        }),
      },
    } as unknown as SessionSnapshot;
    this.deps.registry.register(snapshot, {
      sessionId, workspaceId: input.workspace_uuid, instructionWorkspaceRecord: input.record_uuid, state: "starting", startedAt,
    });

    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let adapter: AgentAdapter | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const { token } = this.deps.issueCapability({
        sessionId, ownerNpub, botNpub, workspaceId: input.workspace_uuid, policy: E1_EXECUTOR_CAPABILITY_POLICY, ttlMs: timeoutMs + 30_000,
      });
      const requiredTool = model.toolPolicy === E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED;
      const turnNonce = requiredTool ? newE1TurnNonce() : undefined;
      const env = buildE1PiAcpEnv({ binaries, agentDir: agentDir.dir, model, wingmanUrl: this.deps.wingmanUrl, capability: token, sessionId, turnNonce });
      const context: AdapterSessionContext = { id: sessionId, port: 0, agent: "pi", host: "127.0.0.1", workingDirectory: agentDir.dir, env };
      adapter = this.deps.createAdapter
        ? this.deps.createAdapter(context, env, this.deps.piAcpCli)
        : new AcpAdapter(context, { agentName: "Pi", protocolVersion: 1, command: this.deps.piAcpCli, env, cancelIsNotification: true, processWorkingDirectory: agentDir.dir });
      this.deps.registry.setState(sessionId, "running");
      const prompt = buildE1ExecutorPrompt(input.decoded, input.author_pubkey);
      const turn = adapter.sendMessage(prompt, "user");
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new E1Error(E1_ERROR_CODES.INSTRUCTION_STALE, "Encrypted executor turn timed out", 409)), timeoutMs);
      });
      await Promise.race([turn, timeout]);
      // pi-acp reports every settled turn as end_turn (length, provider errors and text-only stops included), so under
      // the required-tool policy a reply needs both the gateway's own record of a successful read and the extension's
      // turn evidence (normal final stop after that read, MAC over this exact reply).
      if (requiredTool && !this.deps.registry.hasSucceededToolCall(sessionId, REQUIRED_TOOL_ACTION)) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted executor reply refused: the required thread read did not complete", 422);
      }
      const messages = await adapter.fetchMessages();
      const reply = [...messages].reverse().find((message) => message.role === "agent" || message.role === "assistant");
      const replyBody = typeof reply?.content === "string" ? reply.content.trim() : "";
      if (!replyBody) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted executor produced no final reply", 422);
      if (requiredTool) {
        const evidence = verifyE1TurnEvidence({ dir: agentDir.dir, sessionId, nonceHex: turnNonce!, replyBody });
        if (!evidence.ok) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted executor reply refused: turn evidence ${evidence.reason}`, 422);
      }
      return { replyBody };
    } finally {
      if (timer) clearTimeout(timer);
      this.deps.registry.setState(sessionId, "stopping");
      if (adapter) {
        await adapter.interruptCurrentTurn?.().catch(() => false);
        await adapter.dispose?.().catch(() => undefined);
      }
      this.deps.revokeCapability(sessionId);
      this.deps.registry.unregister(sessionId);
      agentDir.cleanup();
    }
  }
}
