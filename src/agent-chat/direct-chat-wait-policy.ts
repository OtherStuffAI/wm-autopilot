/**
 * Single source for how long a Direct Chat turn may wait for a session's final reply.
 *
 * A turn fails after `idleTimeoutMs` of silence (any change in the observed
 * transcript resets it) or, regardless of activity, after `maxTurnMs`.
 */
export const SESSION_READY_TIMEOUT_MS = 120_000;
export const DEFAULT_REPLY_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_REPLY_CEILING_MS = 3_600_000;

export interface ReplyWaitPolicy {
  idleTimeoutMs: number;
  maxTurnMs: number;
}

export interface ReplyWaitLimits {
  /** Idle window; kept as `timeoutMs` for existing callers. */
  timeoutMs?: number;
  idleTimeoutMs?: number;
  maxTurnMs?: number;
}

function envMs(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function resolveReplyWaitPolicy(
  limits?: ReplyWaitLimits,
  env: Record<string, string | undefined> = Bun.env,
): ReplyWaitPolicy {
  const idleTimeoutMs = limits?.idleTimeoutMs ?? limits?.timeoutMs
    ?? envMs(env, 'DIRECT_CHAT_IDLE_TIMEOUT_MS', DEFAULT_REPLY_IDLE_TIMEOUT_MS);
  const maxTurnMs = limits?.maxTurnMs ?? envMs(env, 'DIRECT_CHAT_MAX_TURN_MS', DEFAULT_REPLY_CEILING_MS);
  return { idleTimeoutMs, maxTurnMs: Math.max(idleTimeoutMs, maxTurnMs) };
}

/** The submission lease must cover readiness plus the longest possible turn. */
export const DIRECT_CHAT_SUBMISSION_LEASE_MS =
  SESSION_READY_TIMEOUT_MS + resolveReplyWaitPolicy().maxTurnMs + 10_000;

/** Cheap change detector over observed transcript cards (new cards, growing commentary, tool output). */
export function transcriptFingerprint(
  messages: ReadonlyArray<{ role: string; content: string; createdAt: string; messageId?: string }>,
  runtimeStatus?: string | null,
): string {
  let total = 0;
  for (const message of messages) total += message.content.length;
  const last = messages.at(-1);
  return `${messages.length}:${total}:${last?.messageId ?? ''}:${last?.role ?? ''}:${runtimeStatus ?? ''}`;
}

export type ReplyWaitExpiry = 'idle' | 'ceiling';

export class ReplyWaitWatch {
  private readonly startedAt: number;
  private lastActivityAt: number;
  private lastFingerprint: string | null = null;

  constructor(readonly policy: ReplyWaitPolicy, private readonly now: () => number = Date.now) {
    this.startedAt = this.lastActivityAt = this.now();
  }

  /** Record an observation; any change from the previous one counts as session activity. */
  observe(fingerprint: string): void {
    if (fingerprint !== this.lastFingerprint) {
      this.lastFingerprint = fingerprint;
      this.lastActivityAt = this.now();
    }
  }

  expired(): ReplyWaitExpiry | null {
    const at = this.now();
    if (at - this.startedAt >= this.policy.maxTurnMs) return 'ceiling';
    if (at - this.lastActivityAt >= this.policy.idleTimeoutMs) return 'idle';
    return null;
  }
}
