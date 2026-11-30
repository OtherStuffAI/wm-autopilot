import type { CodexMessageMirrorCandidate, CodexMessageRecordSource } from "./codex-message-mirror-deduper";

export function isInjectedAgentContext(content: string): boolean {
  return /^# AGENTS\.md instructions for\s+\S+/i.test(content.trimStart());
}

export interface CodexTurnError {
  message: string;
  code: string | null;
  createdAt: string;
}

export function extractCodexTurnError(record: Record<string, unknown>): CodexTurnError | null {
  if (record.type !== "event_msg") return null;
  const payload = record.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const data = payload as Record<string, unknown>;
  if (data.type !== "task_complete") return null;

  const error = data.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const errorData = error as Record<string, unknown>;
  const message = typeof errorData.message === "string" ? errorData.message.trim() : "";
  if (!message) return null;
  const code = typeof errorData.codex_error_info === "string" && errorData.codex_error_info.trim()
    ? errorData.codex_error_info.trim()
    : null;
  return { message, code, createdAt: normaliseTimestamp(record.timestamp) };
}

export function extractEventMessage(record: Record<string, unknown>): (CodexMessageMirrorCandidate & {
  createdAt: string;
}) | null {
  const payload = record.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const data = payload as Record<string, unknown>;
  const createdAt = normaliseTimestamp(record.timestamp);
  const timestampMs = parseTimestampMs(record.timestamp);
  if (record.type === "event_msg") {
    const source: CodexMessageRecordSource = "event_msg";
    const content = typeof data.message === "string" ? data.message.trim() : "";
    if (!content) {
      return null;
    }
    if (data.type === "user_message") {
      return { source, type: "user_message", phase: "", content, createdAt, timestampMs };
    }
    if (data.type === "agent_message") {
      const phase = typeof data.phase === "string" ? data.phase.trim() : "";
      return { source, type: "agent_message", phase, content, createdAt, timestampMs };
    }
    return null;
  }

  if (record.type === "response_item" && data.type === "message") {
    const source: CodexMessageRecordSource = "response_item";
    const role = typeof data.role === "string" ? data.role.trim() : "";
    const content = extractResponseMessageContent(data.content);
    if (!content) {
      return null;
    }
    if (role === "user") {
      return { source, type: "user_message", phase: "", content, createdAt, timestampMs };
    }
    const phase = typeof data.phase === "string" ? data.phase.trim() : "";
    if (role === "assistant" && (phase === "commentary" || phase === "final_answer")) {
      return { source, type: "agent_message", phase, content, createdAt, timestampMs };
    }
  }
  return null;
}

function extractResponseMessageContent(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .map((part) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) {
        return "";
      }
      const text = (part as Record<string, unknown>).text;
      return typeof text === "string" ? text.trim() : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export function normaliseTimestamp(value: unknown): string {
  const timestamp = parseTimestampMs(value);
  if (timestamp !== null) {
    return new Date(timestamp).toISOString();
  }
  return new Date().toISOString();
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}
