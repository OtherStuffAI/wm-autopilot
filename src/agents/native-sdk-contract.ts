import { reportRetentionMetrics } from "./retention-metrics";
import { RetainedCache } from "./retained-cache";
import type { AdapterSessionContext } from "./agent-adapter";
import type { AgentMessage } from "./agent-client";

/** Shared native SDK roles consumed by the existing Markdown/working-notes UI. */
export type NativeActivityRole = "agent-streaming" | "agent-working" | "agent-thinking" | "agent-tools" | "agent-error";

export function isNativeSdkTransport(transport?: string): boolean {
  return transport === "codex-sdk" || transport === "claude-sdk";
}

/** Native SDK IDs are not completion evidence. Only terminal success is final. */
export function isNativeFinalReady(input: {
  nativeTranscriptReady: boolean;
  agentTransport?: string;
  runtimeStatus: string | null;
}): boolean {
  return input.runtimeStatus === "stable"
    || (input.nativeTranscriptReady && !isNativeSdkTransport(input.agentTransport));
}

/** An error card supersedes earlier text in the same turn. */
export function findNativeTurnFinal<T extends { role: string; content: string }>(messages: T[]): T | undefined {
  const outcome = messages.findLast((message) => ["assistant", "agent", "agent-error"].includes(message.role)
    && message.content.trim().length > 0);
  return outcome?.role === "agent-error" ? undefined : outcome;
}

const sdkActivities = new Set<WeakRef<NativeSdkActivity>>();

export function getNativeSdkRetentionMetrics(): Record<string, number> {
  const totals = { adapters: 0, entries: 0, estimatedBytes: 0, maxBytes: 0, maxEntries: 0, evictions: 0, oversized: 0 };
  for (const ref of sdkActivities) {
    const activity = ref.deref();
    if (!activity) { sdkActivities.delete(ref); continue; }
    const metrics = activity.metrics();
    totals.adapters += 1; totals.entries += metrics.entries; totals.estimatedBytes += metrics.estimatedBytes;
    totals.maxBytes += metrics.maxBytes; totals.maxEntries += metrics.maxEntries;
    totals.evictions += metrics.evictions; totals.oversized += metrics.oversized;
  }
  return totals;
}

/** Stable identities let SSE updates and reload snapshots share a single card. */
export class NativeSdkActivity {
  private readonly messages = new Map<string, AgentMessage>();
  private lastTimestamp = 0;
  private turnId: string | undefined;
  private readonly retained = new RetainedCache<AgentMessage>(1024 * 1024, 128, 5 * 60_000);

  constructor(private readonly onMessage: (message: AgentMessage) => void,
    private readonly persistence?: AdapterSessionContext["nativeSdkPersistence"]) {
    sdkActivities.add(new WeakRef(this));
  }

  beginTurn(turnId: string): void {
    this.turnId = turnId;
    if (this.persistence) { this.messages.clear(); this.retained.clear(); }
  }

  clear(): void { this.messages.clear(); this.retained.clear(); }

  metrics() { return this.retained.metrics(); }

  currentTurn(): AgentMessage[] { return this.persistence?.currentTurn(this.turnId) ?? this.snapshot(); }

  upsert(id: string, role: NativeActivityRole | "assistant" | "user", content: string): AgentMessage {
    const existing = this.persistence ? this.retained.get(id) : this.messages.get(id);
    this.lastTimestamp = Math.max(Date.now(), this.lastTimestamp + 1);
    const message: AgentMessage = {
      role, content, messageId: id, turnId: this.turnId,
      createdAt: existing?.createdAt ?? this.persistence?.createdAt?.(id) ?? new Date(this.lastTimestamp).toISOString(),
    };
    // Commit full content before evicting live cards. Sink errors propagate.
    this.persistence?.save(message);
    if (this.persistence) this.retained.set(id, message, (content.length + id.length) * 2 + 256);
    else this.messages.set(id, message);
    reportRetentionMetrics("sdk", getNativeSdkRetentionMetrics());
    this.onMessage({ ...message });
    return message;
  }

  hydrate(messages: AgentMessage[]): void {
    // Durable history is already owned by the store; do not reimport it.
    if (this.persistence) return;
    for (const [index, message] of messages.entries()) {
      const id = message.messageId ?? `history:${index}:${message.createdAt}`;
      this.messages.set(id, { ...message });
      this.lastTimestamp = Math.max(this.lastTimestamp, Date.parse(message.createdAt) || 0);
    }
  }

  snapshot(): AgentMessage[] {
    return (this.persistence ? this.persistence.currentTurn(this.turnId) : [...this.messages.values()]).map((message) => ({ ...message }));
  }
}

/** Tool payloads are data, not Markdown instructions; choose a safe fence. */
export function formatNativeTool(label: string, value: unknown): string {
  const body = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
  const fence = "`".repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((match) => match[0].length + 1)));
  return `${label}\n\n${fence}\n${body}\n${fence}`;
}
