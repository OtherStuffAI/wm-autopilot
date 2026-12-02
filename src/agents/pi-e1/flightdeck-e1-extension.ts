/**
 * Reviewed Pi extension for encrypted Flight Deck executor sessions.
 *
 * Loaded ONLY by `restricted-pi-launcher.ts` via an explicit `-e` path. It deliberately imports no
 * Pi packages and registers exactly the tools in `E1_PI_TOOLS`. Each call goes to the fixed local
 * Autopilot `/api/mcp/wingman/flightdeck` route with the session capability from the launcher's
 * trusted environment; the model cannot choose the URL, session, workspace, channel or thread.
 */
import { randomUUID } from "node:crypto";
import { E1_PI_TOOLS } from "./e1-pi-tool-contract.ts";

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
