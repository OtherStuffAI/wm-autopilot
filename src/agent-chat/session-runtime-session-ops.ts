import { findNativeTurnFinal, isNativeSdkTransport } from "../agents/native-sdk-contract";
import { recordInboxTurn, retractRejectedInboxTurn, type InboxTurn } from './agent-inbox-origins';
import type { AgentType } from '../config';
import { isDirectChatFinalReady } from './direct-chat-final-readiness';
import { ReplyWaitWatch, resolveReplyWaitPolicy, SESSION_READY_TIMEOUT_MS, transcriptFingerprint } from './direct-chat-wait-policy';
import { resolveAuthoritativeSessionMessages } from '../agents/authoritative-session-messages';
import { matchesCodexPrompt } from '../agents/codex-session-discovery';
import type { ProcessManager, SessionOrigin, SessionSnapshot } from '../agents/process-manager';
import { scheduleSessionArchive } from '../storage/session-archiver';
import { parseAgentChatReply } from './session-runtime-decision';
import type { ChatInterceptStateStore } from './chat-intercept-state-store';
import type { AgentDefinitionRecord, ChatInterceptStateRecord, WorkspaceSubscriptionRecord } from './types';
export { sendPromptAndAwaitFinalResponse, inspectAcceptedFinalResponse, PromptBoundaryNotObservedError } from './direct-chat-response';
export type { AcceptedFinalInspection } from './direct-chat-response';

const ASSISTANT_REPLY_POLL_INTERVAL_MS = 250;
const ASSISTANT_REPLY_STABLE_POLLS = 2;
const ASSISTANT_REPLY_DECISION_FALLBACK_STABLE_POLLS = 5;
const NATIVE_SESSION_DISCOVERY_RETRY_MS = 1_000;

export interface AssistantReplyResult {
  content: string;
  createdAt: string;
  settledWithoutStableRuntime?: boolean;
}

export interface AssistantReplyWaitOptions {
  /** Idle window: how long the session may stay silent before the wait fails. */
  timeoutMs?: number;
  idleTimeoutMs?: number;
  /** Hard ceiling on the whole wait, however much activity there is. */
  maxTurnMs?: number;
  pollIntervalMs?: number;
  stablePolls?: number;
  decisionFallbackStablePolls?: number;
  onAccepted?: () => void | Promise<void>;
  onPoll?: () => void | Promise<void>;
  promptBoundaryTimeoutMs?: number;
  /** Strict inbox: the turn being delivered (its subscription and trigger event); recorded as the session's current origin. */
  inboxTurn?: InboxTurn | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncateText(value: string, maxLength = 120): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  if (!compact) {
    return '';
  }
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 3)}...` : compact;
}

export function resolveReusableSession(
  manager: ProcessManager,
  intercept: ChatInterceptStateRecord,
  idleRetentionMs: number,
): SessionSnapshot | null {
  if (!intercept.sessionId) {
    return null;
  }
  const session = manager.getSession(intercept.sessionId);
  if (!session) {
    return null;
  }
  if (session.status !== 'running' && session.status !== 'starting') {
    return null;
  }
  if (hasExpiredRetention(intercept, idleRetentionMs)) {
    return null;
  }
  return session;
}

export async function createAgentChatSession(params: {
  defaultAgent: AgentType;
  manager: ProcessManager;
  agent: AgentDefinitionRecord;
  intercept: ChatInterceptStateRecord;
  subscription: WorkspaceSubscriptionRecord;
}): Promise<SessionSnapshot> {
  const sessionName = `${params.agent.label || params.agent.agentId} Chat ${truncateText(params.intercept.threadId, 20)}`;
  const origin: SessionOrigin = {
    type: 'agent-chat',
    id: params.intercept.routingKey,
    label: `${params.agent.agentId} ${truncateText(params.intercept.channelId, 12)}:${truncateText(params.intercept.threadId, 12)}`,
  };
  return await params.manager.createSession(
    params.defaultAgent,
    params.agent.workingDirectory,
    sessionName,
    origin,
    undefined,
    params.subscription.managedByNpub ?? undefined,
    {
      AGENT: true,
      role: 'agent-chat',
      routedBy: 'agent-chat',
      agentChatAgentId: params.agent.agentId,
      agentChatBotNpub: params.agent.botNpub,
      createdByNpub: params.subscription.managedByNpub ?? undefined,
      lastManagedByNpub: params.subscription.managedByNpub ?? undefined,
      chargeToNpub: params.subscription.managedByNpub ?? undefined,
    },
  );
}

export async function sendPromptAndAwaitAssistantReply(
  manager: ProcessManager,
  sessionId: string,
  prompt: string,
  waitOptions?: AssistantReplyWaitOptions,
): Promise<AssistantReplyResult> {
  const adapter = manager.getAdapter(sessionId);
  if (!adapter) {
    throw new Error(`No adapter available for session ${sessionId}.`);
  }
  await adapter.waitForReady({
    timeoutMs: SESSION_READY_TIMEOUT_MS,
    pollIntervalMs: 250,
  });
  const initialMessages = await adapter.fetchMessages().catch(() => []);
  const inboxTurnRow = recordInboxTurn(sessionId, waitOptions?.inboxTurn);
  try {
    await adapter.sendMessage(prompt, 'user');
  } catch (error) {
    retractRejectedInboxTurn(inboxTurnRow, error); // only a proven rejection keeps the previous turn's origin
    throw error;
  }
  await waitOptions?.onAccepted?.();
  return await awaitAssistantReply(manager, sessionId, new Set(initialMessages.map(messageIdentity)), waitOptions);
}

export async function awaitAcceptedFinalResponse(
  manager: ProcessManager,
  sessionId: string,
  prompt: string,
  sourceMessageIds: string[],
  waitOptions?: Pick<AssistantReplyWaitOptions, 'timeoutMs' | 'idleTimeoutMs' | 'maxTurnMs' | 'pollIntervalMs' | 'onPoll'> & { acceptedAt?: string },
): Promise<AssistantReplyResult> {
  const acceptedAtMs = Date.parse(waitOptions?.acceptedAt ?? '');
  const sentAtMs = Number.isFinite(acceptedAtMs) ? acceptedAtMs : Date.now();
  await manager.captureAgentapiCodexSessionIdFromPrompt?.(sessionId, prompt, { sentAtMs, attempts: 1, retryMs: 0 });
  const pollIntervalMs = Math.max(10, waitOptions?.pollIntervalMs ?? ASSISTANT_REPLY_POLL_INTERVAL_MS);
  const transcriptRefreshIntervalMs = waitOptions?.pollIntervalMs === undefined ? 400 : pollIntervalMs;
  const watch = new ReplyWaitWatch(resolveReplyWaitPolicy(waitOptions));
  let nextNativeDiscoveryAt = Date.now() + NATIVE_SESSION_DISCOVERY_RETRY_MS;
  while (!watch.expired()) {
    let session = manager.getSession(sessionId);
    if (!session) throw new Error(`Accepted Direct Chat session ${sessionId} is missing.`);
    const adapter = manager.getAdapter(sessionId);
    const nativeCodexMissing = session.agent === 'codex'
      && !adapter?.deliversPromptsDirectly?.()
      && !(
        session.metadata?.nativeAgentSession?.agent === 'codex'
        && session.metadata.nativeAgentSession.sessionId
      );
    if (nativeCodexMissing && Date.now() >= nextNativeDiscoveryAt) {
      await manager.captureAgentapiCodexSessionIdFromPrompt?.(sessionId, prompt, {
        sentAtMs,
        attempts: 1,
        retryMs: 0,
      });
      nextNativeDiscoveryAt = Date.now() + NATIVE_SESSION_DISCOVERY_RETRY_MS;
      session = manager.getSession(sessionId) ?? session;
    }
    let liveMessages: Array<{ role: string; content: string; createdAt: string }> = [];
    let runtimeStatus: Awaited<ReturnType<NonNullable<typeof adapter>['fetchStatus']>> | null = null;
    if (adapter) {
      [liveMessages, runtimeStatus] = await Promise.all([
        session.metadata?.nativeAgentSession?.agent === "codex" && !adapter.deliversPromptsDirectly?.()
          ? Promise.resolve([]) : adapter.fetchMessages().catch(() => []),
        adapter.fetchStatus().catch(() => null),
      ]);
    }
    const nativeCodexReady = session.agent === 'codex'
      && session.metadata?.nativeAgentSession?.agent === 'codex'
      && Boolean(session.metadata.nativeAgentSession.sessionId);
    const authoritativeMessages = nativeCodexReady && !isNativeSdkTransport(session.metadata?.agentTransport)
      ? await resolveAuthoritativeSessionMessages(session, liveMessages, {
          requireNative: true,
          minimumRefreshIntervalMs: transcriptRefreshIntervalMs,
        })
      : adapter?.deliversPromptsDirectly?.() ? liveMessages : [];
    watch.observe(transcriptFingerprint(authoritativeMessages, runtimeStatus));
    await waitOptions?.onPoll?.();
    const boundaryIndex = authoritativeMessages.findLastIndex((message) => {
      if (message.role !== 'user') return false;
      if (matchesCodexPrompt(message.content, prompt)) return true;
      return sourceMessageIds.some((id) => message.content.includes(id));
    });
    const finalMessage = findNativeTurnFinal(boundaryIndex >= 0 ? authoritativeMessages.slice(boundaryIndex + 1) : []);
    if (finalMessage && isDirectChatFinalReady({
      nativeCodexReady: Boolean(nativeCodexReady), agentTransport: session.metadata?.agentTransport, runtimeStatus,
    })) {
      return { content: finalMessage.content, createdAt: finalMessage.createdAt };
    }
    // A session that exited without a final will never produce one; fail now rather than idling out.
    if (session.status !== 'running' && session.status !== 'starting') {
      throw new Error(`Accepted Direct Chat session ${sessionId} stopped without a recoverable final response.`);
    }
    await sleep(pollIntervalMs);
  }
  const finalSession = manager.getSession(sessionId);
  const finalAdapter = manager.getAdapter(sessionId);
  if (finalSession?.agent === 'codex'
    && !finalAdapter?.deliversPromptsDirectly?.()
    && !(finalSession.metadata?.nativeAgentSession?.agent === 'codex'
      && finalSession.metadata.nativeAgentSession.sessionId)) {
    throw new Error(`Timed out waiting for accepted Direct Chat session ${sessionId}: native Codex session was not captured; terminal output was rejected.`);
  }
  throw new Error(`Timed out waiting for accepted Direct Chat session ${sessionId} to produce a final response.`);
}

export function hasExpiredRetention(intercept: ChatInterceptStateRecord, idleRetentionMs: number): boolean {
  const lastActivityAt = Date.parse(intercept.lastActivityAt);
  if (!Number.isFinite(lastActivityAt)) {
    return false;
  }
  return Date.now() - lastActivityAt >= idleRetentionMs;
}

export async function archiveChatSession(params: {
  manager: ProcessManager;
  interceptStore: ChatInterceptStateStore;
  intercept: ChatInterceptStateRecord;
  reason: string;
}): Promise<ChatInterceptStateRecord> {
  if (params.intercept.sessionId) {
    try {
      const stopped = await params.manager.stopSession(params.intercept.sessionId);
      if (stopped) {
        scheduleSessionArchive(params.intercept.sessionId, params.manager);
        await logSession(params.manager, stopped.id, `[agent-chat] session archived (${params.reason})`);
      } else if (!params.manager.getSession(params.intercept.sessionId)) {
        scheduleSessionArchive(params.intercept.sessionId, params.manager);
      }
    } catch (error) {
      await logSession(
        params.manager,
        params.intercept.sessionId,
        `[agent-chat] archive stop failed (${params.reason}): ${error instanceof Error ? error.message : 'Unknown error.'}`,
      );
    }
  }
  return saveIntercept(params.interceptStore, params.intercept, {
    sessionId: null,
    state: 'archived',
    pendingMessageCount: 0,
    lastActivityAt: new Date().toISOString(),
  });
}

export async function archiveExpiredSessionIfNeeded(params: {
  manager: ProcessManager;
  interceptStore: ChatInterceptStateStore;
  intercept: ChatInterceptStateRecord;
  idleRetentionMs: number;
  clearIdleTimer: (routingKey: string) => void;
}): Promise<ChatInterceptStateRecord> {
  if (params.intercept.state !== 'idle' || !params.intercept.sessionId) {
    return params.intercept;
  }
  if (!hasExpiredRetention(params.intercept, params.idleRetentionMs)) {
    return params.intercept;
  }
  params.clearIdleTimer(params.intercept.routingKey);
  return await archiveChatSession({
    manager: params.manager,
    interceptStore: params.interceptStore,
    intercept: params.intercept,
    reason: 'retention-expired',
  });
}

export function resolveRecoveryState(params: {
  manager: ProcessManager;
  intercept: ChatInterceptStateRecord;
  idleRetentionMs: number;
}): Partial<ChatInterceptStateRecord> {
  const reusable = resolveReusableSession(params.manager, params.intercept, params.idleRetentionMs);
  if (reusable) {
    return {
      sessionId: reusable.id,
      state: 'idle',
      pendingMessageCount: 0,
      lastActivityAt: new Date().toISOString(),
    };
  }
  return {
    sessionId: null,
    state: hasExpiredRetention(params.intercept, params.idleRetentionMs) ? 'archived' : 'pending',
    pendingMessageCount: 0,
    lastActivityAt: new Date().toISOString(),
  };
}

export function consumePendingMessages(
  interceptStore: ChatInterceptStateStore,
  routingKey: string,
  consumedCount: number,
): number {
  const latest = interceptStore.getByRoutingKey(routingKey);
  const currentCount = latest?.pendingMessageCount ?? 0;
  return Math.max(0, currentCount - consumedCount);
}

export function saveIntercept(
  interceptStore: ChatInterceptStateStore,
  intercept: ChatInterceptStateRecord,
  patch: Partial<ChatInterceptStateRecord>,
): ChatInterceptStateRecord {
  const latest = interceptStore.getByRoutingKey(intercept.routingKey) ?? intercept;
  return interceptStore.save({
    ...latest,
    ...patch,
    updatedAt: new Date().toISOString(),
  });
}

export function logSession(manager: ProcessManager, sessionId: string, entry: string): Promise<void> {
  manager.appendSessionLog(sessionId, entry);
  return Promise.resolve();
}

async function awaitAssistantReply(
  manager: ProcessManager,
  sessionId: string,
  initialMessageIds: Set<string>,
  options?: AssistantReplyWaitOptions,
): Promise<AssistantReplyResult> {
  const pollIntervalMs = Math.max(10, options?.pollIntervalMs ?? ASSISTANT_REPLY_POLL_INTERVAL_MS);
  const stablePollTarget = Math.max(1, options?.stablePolls ?? ASSISTANT_REPLY_STABLE_POLLS);
  const fallbackStablePollTarget = Math.max(
    stablePollTarget,
    options?.decisionFallbackStablePolls ?? ASSISTANT_REPLY_DECISION_FALLBACK_STABLE_POLLS,
  );
  const watch = new ReplyWaitWatch(resolveReplyWaitPolicy(options));
  let lastSeenContent = '';
  let stablePolls = 0;
  let settledFallbackReply: AssistantReplyResult | null = null;

  while (!watch.expired()) {
    const session = manager.getSession(sessionId);
    const adapter = manager.getAdapter(sessionId);
    if (!adapter) {
      if (settledFallbackReply) {
        return settledFallbackReply;
      }
      throw new Error(`Session ${sessionId} no longer has an adapter.`);
    }

    let messages: Array<{ role: string; content: string; createdAt: string }>;
    try {
      messages = await adapter.fetchMessages();
    } catch {
      await sleep(pollIntervalMs);
      continue;
    }

    watch.observe(transcriptFingerprint(messages));
    const assistantMessages = messages
      .filter((message) => !initialMessageIds.has(messageIdentity(message)))
      .filter((message) => (message.role === 'assistant' || message.role === 'agent') && message.content.trim().length > 0);
    const newAssistantMessage = assistantMessages[assistantMessages.length - 1];

    if (!newAssistantMessage) {
      if (!session || (session.status !== 'running' && session.status !== 'starting')) {
        throw new Error(`Session ${sessionId} stopped before producing a reply.`);
      }
      await sleep(pollIntervalMs);
      continue;
    }

    const parsedReply = parseAgentChatReply(newAssistantMessage.content);
    const hasParseableDecision = parsedReply.decision !== 'failed';
    const readyForHandoff = session?.agentRuntimeStatus === 'stable' || session?.agentRuntimeStatus == null;
    const contentUnchanged = newAssistantMessage.content === lastSeenContent;
    if (contentUnchanged) {
      stablePolls += 1;
    } else {
      lastSeenContent = newAssistantMessage.content;
      stablePolls = 1;
    }

    if (readyForHandoff && stablePolls >= stablePollTarget) {
      return {
        content: newAssistantMessage.content.trim(),
        createdAt: newAssistantMessage.createdAt,
      };
    }

    if (hasParseableDecision && stablePolls >= fallbackStablePollTarget) {
      settledFallbackReply = {
        content: newAssistantMessage.content.trim(),
        createdAt: newAssistantMessage.createdAt,
        settledWithoutStableRuntime: !readyForHandoff,
      };
      if (!session || (session.status !== 'running' && session.status !== 'starting') || !readyForHandoff) {
        return settledFallbackReply;
      }
    }

    if (!session || (session.status !== 'running' && session.status !== 'starting')) {
      if (settledFallbackReply) {
        return settledFallbackReply;
      }
      throw new Error(`Session ${sessionId} stopped before producing a reply.`);
    }

    await sleep(pollIntervalMs);
  }

  throw new Error(`Timed out waiting for an assistant reply from session ${sessionId}.`);
}

function messageIdentity(message: { role: string; createdAt: string; messageId?: string }): string {
  return message.messageId ?? `${message.role}:${message.createdAt}`;
}
