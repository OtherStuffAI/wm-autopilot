/**
 * Reviewed Pi extension for encrypted Flight Deck executor sessions.
 *
 * Loaded ONLY by `restricted-pi-launcher.ts` via an explicit `-e` path. It deliberately imports no
 * Pi packages and registers exactly the tools in `E1_PI_TOOLS`. Each call goes to the fixed local
 * Autopilot `/api/mcp/wingman/flightdeck` route with the session capability from the launcher's
 * trusted environment; the model cannot choose the URL, session, workspace, channel or thread.
 */
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { E1_PI_TOOLS } from "./e1-pi-tool-contract.ts";
import { computeE1TurnMac, E1_TURN_NONCE_ENV, isE1TurnNonce, writeE1TurnEvidenceOnce, type E1TurnEvidenceFields } from "./e1-turn-evidence.ts";
import { E1_PI_TOOL_POLICY_ENV, E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED } from "./restricted-pi-launcher.ts";

interface ToolTextResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}

interface MinimalExtensionApi {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolTextResult>;
  }): void;
  on(event: "before_provider_request", handler: (event: { payload: unknown }) => unknown): void;
  on(event: "message_end", handler: (event: { message?: unknown }) => void): void;
  on(event: "tool_execution_end", handler: (event: { toolName?: unknown; result?: unknown; isError?: unknown }) => void): void;
  on(event: "agent_settled", handler: () => void): void;
}

const FORCED_TOOL = E1_PI_TOOLS[0].name;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True only for exactly one function tool named like the single E1 tool (never invents or widens tools). */
function offersOnlyTheE1Tool(tools: unknown): boolean {
  if (!Array.isArray(tools) || tools.length !== 1 || !isRecord(tools[0])) return false;
  const fn = tools[0].function;
  return tools[0].type === "function" && isRecord(fn) && fn.name === FORCED_TOOL;
}

/** Tool history: a role "tool" result or an assistant message carrying tool_calls. Reads no content. */
function hasToolHistory(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => isRecord(message)
    && (message.role === "tool" || (message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0)));
}

/**
 * `first_request_required` (isolation runs only). Pi sends the payload unchanged if a handler throws, so this is a
 * total pure function. Only for exactly the E1 tool: the first request of the turn (no tool history) requires a
 * tool call at temperature 0; later requests only pin temperature 0 (tool choice left to the model). Never touches
 * model, messages, tools or stream; reads only roles and tool-call presence; logs nothing.
 */
export function applyFirstRequestRequired(payload: unknown): unknown {
  if (!isRecord(payload) || !offersOnlyTheE1Tool(payload.tools)) return payload;
  return hasToolHistory(payload.messages) ? { ...payload, temperature: 0 } : { ...payload, tool_choice: "required", temperature: 0 };
}

/**
 * `first_request_required` turn evidence (see e1-turn-evidence.ts). Counts message_end/tool_execution_end events,
 * remembers the first thread read whose result reported HTTP 2xx (the tool reports failures as text without
 * throwing, so isError alone is not success), the last assistant message and whether text preceded the read, and
 * concatenates the assistant text
 * exactly as pi-acp streams it to the executor. At agent_settled it writes the content-free evidence once; any
 * failure leaves no file, which the executor refuses. Reads no tool output and logs nothing.
 */
function registerTurnEvidence(pi: MinimalExtensionApi, sessionId: string, nonce: string, dir: string): void {
  let seq = 0;
  let readOkSeq: number | null = null;
  let last: { seq: number; stopReason: string; toolCalls: number } | null = null;
  let assistantText = "";
  let preReadText = false;
  let written = false;
  pi.on("message_end", (event) => {
    const message = event?.message;
    if (!isRecord(message) || message.role !== "assistant") return;
    seq += 1;
    const parts = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
    for (const part of parts) if (part.type === "text" && typeof part.text === "string") assistantText += part.text;
    if (readOkSeq === null && assistantText.trim() !== "") preReadText = true;
    last = { seq, stopReason: String(message.stopReason), toolCalls: parts.filter((part) => part.type === "toolCall").length };
  });
  pi.on("tool_execution_end", (event) => {
    seq += 1;
    const details = isRecord(event?.result) && isRecord(event.result.details) ? event.result.details : null;
    const status = details?.status;
    if (readOkSeq === null && event?.toolName === FORCED_TOOL && event.isError !== true
      && typeof status === "number" && status >= 200 && status < 300) readOkSeq = seq;
  });
  pi.on("agent_settled", () => {
    if (written || !last) return;
    written = true;
    try {
      const fields: E1TurnEvidenceFields = {
        v: 1, session_id: sessionId, completed: true, read_ok_seq: readOkSeq,
        final_seq: last.seq, final_stop_reason: last.stopReason, final_tool_calls: last.toolCalls, pre_read_text: preReadText,
      };
      writeE1TurnEvidenceOnce(dir, { ...fields, mac: computeE1TurnMac(nonce, fields, assistantText) });
    } catch {
      // No file means the executor refuses the reply.
    }
  });
}

const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):\d{1,5}$/;
const MAX_RESULT_CHARS = 200_000;

function readTrustedEnv(): { baseUrl: string; capability: string; sessionId: string } {
  const baseUrl = (process.env.WINGMAN_URL ?? "").trim().replace(/\/+$/, "");
  const capability = (process.env.WINGMAN_CAPABILITY ?? "").trim();
  const sessionId = (process.env.SESSION_ID ?? "").trim();
  if (!LOOPBACK_URL.test(baseUrl) || !capability || !sessionId) {
    throw new Error("Encrypted Flight Deck extension requires trusted loopback WINGMAN_URL, WINGMAN_CAPABILITY and SESSION_ID");
  }
  return { baseUrl, capability, sessionId };
}

function pickArguments(params: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (params[key] !== undefined) picked[key] = params[key];
  }
  return picked;
}

export default function flightDeckE1Extension(pi: MinimalExtensionApi): void {
  const env = readTrustedEnv();
  const toolPolicy = process.env[E1_PI_TOOL_POLICY_ENV];
  if (toolPolicy !== undefined && toolPolicy !== E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED) throw new Error("Invalid E1 Pi tool policy");
  if (toolPolicy === E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED) {
    const nonce = process.env[E1_TURN_NONCE_ENV];
    const dir = process.env.PI_CODING_AGENT_DIR ?? "";
    if (!isE1TurnNonce(nonce) || !isAbsolute(dir) || dir !== process.env.HOME) throw new Error("Invalid E1 turn evidence environment");
    pi.on("before_provider_request", (event) => applyFirstRequestRequired(event?.payload));
    registerTurnEvidence(pi, env.sessionId, nonce, dir);
  }
  for (const tool of E1_PI_TOOLS) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters as unknown as Record<string, unknown>,
      async execute(_toolCallId, params, signal) {
        const response = await fetch(`${env.baseUrl}/api/mcp/wingman/flightdeck`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${env.capability}`,
            "x-wingman-capability-nonce": randomUUID().replaceAll("-", ""),
          },
          body: JSON.stringify({ ...pickArguments(params ?? {}, tool.argumentKeys), sessionId: env.sessionId, action: tool.action }),
          signal,
        });
        const text = (await response.text()).slice(0, MAX_RESULT_CHARS);
        if (!response.ok) {
          return { content: [{ type: "text", text: `Tool unavailable (${response.status}): ${text}` }], details: { status: response.status } };
        }
        return { content: [{ type: "text", text }], details: { status: response.status } };
      },
    });
  }
}
