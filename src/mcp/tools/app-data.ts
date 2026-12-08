import { z } from "zod";
import { isAppDataSuffix, type JsonRecord } from "../../app-data/client";
import {
  capabilityNip98Fetch,
  readApprovedAppDataBindings,
  type ApprovedAppDataBinding,
  type CapabilityClientContext,
} from "../capability-client";

const MAX_RESPONSE_BYTES = 1_048_576;

export const appDataSchema = {
  action: z.enum(["bindings", "request"]).describe("bindings lists the App Data namespaces this session may use; request calls one"),
  app_npub: z.string().optional().describe("Approved data app npub; may be omitted when exactly one binding is approved"),
  manifest_version: z.string().regex(/^[1-9][0-9]{0,18}$/).optional().describe("App Data manifest version header, required for request"),
  method: z.enum(["GET", "POST", "PATCH", "DELETE"]).optional(),
  path: z.string().optional().describe("Path beneath the namespace, e.g. /capabilities, /tables/<table>/query, /tables/<table>/rows/<id>, /batch"),
  body: z.record(z.string(), z.unknown()).optional().describe("JSON body for POST/PATCH/DELETE"),
};

export const appDataDescription =
  "Generic App Data access under this session's existing signing approval. Never signs arbitrary URLs: the origin, workspace and app " +
  "come from the broker's approved binding list and only App Data table, row, batch, sync and capability paths are allowed. " +
  "NStack still enforces the agent's own row and table permissions on every call.";

type ToolResult = { isError?: boolean; content: Array<{ type: "text"; text: string }> };
const text = (value: unknown, isError = false): ToolResult => ({
  ...(isError ? { isError } : {}),
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

export function selectBinding(bindings: ApprovedAppDataBinding[], appNpub?: string): ApprovedAppDataBinding {
  const matches = appNpub ? bindings.filter((binding) => binding.appNpub === appNpub) : bindings;
  if (matches.length === 1) return matches[0]!;
  throw new Error(matches.length === 0
    ? "no approved App Data binding for this session and workspace"
    : "several App Data bindings are approved; pass app_npub");
}

export async function handleAppData(
  params: { action: "bindings" | "request"; app_npub?: string; manifest_version?: string; method?: string; path?: string; body?: JsonRecord },
  context?: CapabilityClientContext,
): Promise<ToolResult> {
  try {
    const bindings = await readApprovedAppDataBindings(context);
    if (params.action === "bindings") return text({ bindings });
    const binding = selectBinding(bindings, params.app_npub);
    const method = params.method ?? "GET";
    const path = params.path ?? "";
    if (!isAppDataSuffix(path)) return text("path is not an allowed App Data path", true);
    if (!params.manifest_version) return text("manifest_version is required", true);
    if (method === "GET" && params.body) return text("GET takes no body", true);
    const body = params.body === undefined ? undefined : JSON.stringify(params.body);
    const url = `${binding.origin}/api/v5/workspaces/${binding.workspaceId}/apps/${binding.appNpub}${path}`;
    const response = await capabilityNip98Fetch(url, {
      method,
      redirect: "error",
      headers: { "content-type": "application/json", "x-nstack-app-data-manifest-version": params.manifest_version },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(30_000),
    }, context);
    const answer = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    return text(`HTTP ${response.status}\n${answer}`, !response.ok);
  } catch (error) {
    return text(`App Data request failed: ${(error as Error).message}`, true);
  }
}
