import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { nip19 } from "nostr-tools";
import { writeServerLog } from "../logging/server-logger";
import type { SessionSnapshot } from "../agents/process-manager";
import { E1_ERROR_CODES, E1Error } from "../crypto/workspace-e1.ts";
import type { SessionCapabilityPolicy } from "../signing/capability-broker";
import { buildFlightDeckSessionMetadata } from "./flightdeck-session-metadata";
import type { WorkspaceSubscriptionRecord } from "./types";
import type { WorkspaceE1ModelRunner } from "./workspace-e1-dispatch";
import { E1_EXECUTOR_CAPABILITY_POLICY, E1_EXECUTOR_SESSION_CLASS, type E1ExecutorRegistry } from "./workspace-e1-executor";

/**
 * Deterministic E1 reasoner for isolated encryption qualification (scripted, NO model).
 *
 * It replaces only the reasoning step. The executor session, capability, typed tool route, gateway (signed thread binding,
 * custody decrypt under live authority, audit), dispatch, encryption, storage and outbox are the production path. The runner
 * reads the originating thread with one real loopback POST to the typed Flight Deck route under its own session capability and
 * replies with every non-instruction, non-bot message body in thread order. It never invents text: no candidate or an
 * over-limit quote is refused before any effect.
 */

export const E1_REASONER_ENV = "ENC_ISO_E1_REASONER";
export const E1_REASONER_DETERMINISTIC = "deterministic-thread-fact-v1";
const PI_TOOL_POLICY_ENV = "ENC_ISO_PI_TOOL_POLICY";
const TYPED_ROUTE = "/api/mcp/wingman/flightdeck";
const DEFAULT_TIMEOUT_MS = 60_000;
const THREAD_READ_LIMIT = 50;
export const E1_DETERMINISTIC_QUOTE_MAX_BYTES = 4096;
const REPLY_HEADER = `[${E1_REASONER_DETERMINISTIC}] Quoted from this thread (scripted, no model):`;
/** Restart-proof fixture file name, directly under the private executor root (isolated harness tmpfs). */
export const E1_DETERMINISTIC_HOLD_FILE = "deterministic-hold";
/** The one reviewed hold bound; the isolated harness pins this exact literal (readiness + AP-source cross-check). */
export const DETERMINISTIC_HOLD_BOUND_MS = 600_000;
const HOLD_POLL_MS = 250;

export type E1ReasonerMode = "pi" | "deterministic" | "unavailable";

/**
 * Trusted env only. Absent: the restricted Pi executor, unchanged. Exactly `deterministic-thread-fact-v1` on the restricted
 * host with no Pi tool policy: the deterministic runner. Anything else (unknown or empty value, off the restricted host, or
 * combined with any Pi tool-policy entry) makes the executor unavailable.
 */
export function parseE1Reasoner(env: Record<string, string | undefined>, restrictedHost: boolean): E1ReasonerMode {
  const value = env[E1_REASONER_ENV];
  if (value === undefined) return "pi";
  if (value !== E1_REASONER_DETERMINISTIC || !restrictedHost || env[PI_TOOL_POLICY_ENV] !== undefined) return "unavailable";
  return "deterministic";
}

interface ThreadMessage {
  id?: unknown;
  author_pubkey?: unknown;
  body?: unknown;
}

/** The reply quotes all non-instruction, non-bot bodies in the order the gateway returned them; null if none or over the limit. */
export function deriveThreadFactReply(messages: readonly ThreadMessage[], input: { instructionRecordUuid: string; botPubkeyHex: string }): string | null {
  const bodies = messages
    .filter((message) => message.id !== input.instructionRecordUuid && message.author_pubkey !== input.botPubkeyHex)
    .map((message) => (typeof message.body === "string" ? message.body : ""))
    .filter((body) => body.trim() !== "");
  if (bodies.length === 0) return null;
  const quote = bodies.join("\n");
  if (new TextEncoder().encode(quote).length > E1_DETERMINISTIC_QUOTE_MAX_BYTES) return null;
  return `${REPLY_HEADER}\n${quote}`;
}

export interface DeterministicE1ModelRunnerDeps {
  registry: E1ExecutorRegistry;
  subscription: WorkspaceSubscriptionRecord;
  wingmanUrl: string;
  issueCapability: (input: { sessionId: string; ownerNpub: string; botNpub: string; workspaceId: string; policy: SessionCapabilityPolicy; ttlMs: number }) => { token: string };
  revokeCapability: (sessionId: string) => void;
  timeoutMs?: number;
  /**
   * Isolated restart-proof fixture: while this exact file exists (regular, owned by this process uid, mode 0600, empty), the turn
   * waits after the dispatcher's claim and before any session, capability or read. It can only delay a turn; the composition passes
   * it only in the deterministic reasoner on the restricted isolated test host.
   */
  holdPath?: string;
  /** Test seams for the hold bound and poll interval. */
  holdMaxMs?: number;
  holdPollMs?: number;
}

export type E1DeterministicHoldState = "absent" | "held" | "invalid";

/** Presence only (content is never read). Anything other than a regular, owned, 0600, empty file is not a hold. */
export function e1DeterministicHoldState(path: string): E1DeterministicHoldState {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return "absent";
  }
  if (!stat.isFile()) return "invalid";
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return "invalid";
  if ((stat.mode & 0o777) !== 0o600 || stat.size !== 0) return "invalid";
  return "held";
}

function botPubkeyHexOf(botNpub: string): string {
  const decoded = nip19.decode(botNpub);
  if (decoded.type !== "npub") throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Executor subscription bot identity is not an npub", 409);
  return decoded.data;
}

export class DeterministicE1ModelRunner implements WorkspaceE1ModelRunner {
  constructor(private readonly deps: DeterministicE1ModelRunnerDeps) {}

  /** Hold before any session, capability or read; past its own bound the turn is refused (never falls through to a read). */
  private async waitWhileHeld(input: { execution_id?: string; instruction_uuid?: string }): Promise<void> {
    const holdPath = this.deps.holdPath;
    if (!holdPath) return;
    const initial = e1DeterministicHoldState(holdPath);
    if (initial === "invalid") {
      writeServerLog("WARN", "[workspace-e1-deterministic]", { event: "hold-invalid" });
      return;
    }
    if (initial === "absent") return;
    writeServerLog("INFO", "[workspace-e1-deterministic]", { event: "hold-observed", execution_id: input.execution_id ?? null, instruction_uuid: input.instruction_uuid ?? null });
    const deadline = Date.now() + (this.deps.holdMaxMs ?? DETERMINISTIC_HOLD_BOUND_MS);
    while (e1DeterministicHoldState(holdPath) === "held") {
      if (Date.now() >= deadline) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Deterministic hold bound exceeded", 422);
      }
      await Bun.sleep(this.deps.holdPollMs ?? HOLD_POLL_MS);
    }
  }

  async runInference(input: Parameters<WorkspaceE1ModelRunner["runInference"]>[0]): ReturnType<WorkspaceE1ModelRunner["runInference"]> {
    const subscription = this.deps.subscription;
    const ownerNpub = subscription.managedByNpub?.trim();
    const botNpub = subscription.botNpub?.trim();
    if (!ownerNpub || !botNpub || subscription.workspaceId !== input.workspace_uuid) {
      throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Executor subscription does not match the instruction workspace", 409);
    }
    const botPubkeyHex = botPubkeyHexOf(botNpub);
    await this.waitWhileHeld(input);
    const sessionId = `e1-exec-${randomUUID()}`;
    const startedAt = new Date().toISOString();
    const snapshot = {
      id: sessionId,
      agent: "deterministic",
      port: 0,
      name: "Encrypted executor (deterministic)",
      status: "running",
      startedAt,
      command: [],
      workingDirectory: "",
      logs: [],
      npub: ownerNpub,
      metadata: {
        AGENT: true,
        role: "agent-chat",
        sessionClass: E1_EXECUTOR_SESSION_CLASS,
        encryptedWorkspace: true,
        workspaceEncryptionMode: "encrypted_active",
        agentChatBotNpub: botNpub,
        e1Reasoner: E1_REASONER_DETERMINISTIC,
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
    try {
      const { token } = this.deps.issueCapability({
        sessionId, ownerNpub, botNpub, workspaceId: input.workspace_uuid, policy: E1_EXECUTOR_CAPABILITY_POLICY, ttlMs: timeoutMs + 30_000,
      });
      this.deps.registry.setState(sessionId, "running");
      // One real HTTP call through the caller gate, capability broker, MCP route and E1 tool gateway (never a direct handler call).
      let response: Response;
      try {
        response = await fetch(`${this.deps.wingmanUrl.replace(/\/+$/, "")}${TYPED_ROUTE}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "x-wingman-capability-nonce": randomUUID().replaceAll("-", ""),
          },
          body: JSON.stringify({ action: "thread_read", sessionId, limit: THREAD_READ_LIMIT }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if ((error as Error).name === "TimeoutError") throw new E1Error(E1_ERROR_CODES.INSTRUCTION_STALE, "Encrypted executor turn timed out", 409);
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted executor thread read failed", 422);
      }
      const payload = await response.json().catch(() => null) as { code?: unknown; messages?: unknown } | null;
      if (!response.ok) {
        if (payload?.code === E1_ERROR_CODES.AUTHORITY_CHANGED) throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, "Live authority revoked for the thread read", 409);
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Encrypted executor thread read refused (${response.status})`, 422);
      }
      // The gateway's own record of a successful read for THIS session, not the response body, admits a reply.
      const messages = payload?.messages;
      if (!this.deps.registry.hasSucceededToolCall(sessionId, "thread_read") || !Array.isArray(messages)) {
        throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted executor reply refused: the required thread read did not complete", 422);
      }
      const replyBody = deriveThreadFactReply(messages as ThreadMessage[], { instructionRecordUuid: input.record_uuid, botPubkeyHex });
      if (!replyBody) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "Encrypted executor reply refused: no quotable thread content within the limit", 422);
      return { replyBody };
    } finally {
      this.deps.registry.setState(sessionId, "stopping");
      this.deps.revokeCapability(sessionId);
      this.deps.registry.unregister(sessionId);
    }
  }
}

/** Runner for an unavailable reasoner configuration; executorReady() already refuses, so this is never reached in normal flow. */
export const UNAVAILABLE_E1_MODEL_RUNNER: WorkspaceE1ModelRunner = {
  async runInference() {
    throw new E1Error(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, "Encrypted executor reasoner configuration is unavailable", 409);
  },
};
