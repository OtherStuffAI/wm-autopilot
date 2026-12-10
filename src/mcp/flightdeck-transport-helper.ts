import { readBoundedBody, DecodedResponseTooLarge } from "../heartbeat/bounded-response.ts";
import { permitsRecordSyncTransport } from "./record-sync-transport-policy.ts";
import { validRecordSyncAcknowledgement } from "./record-sync-ack-policy.ts";
import { readTowerResponseBytes } from "./tower-response-bytes";
import { createHash } from "node:crypto";
import { verifyEvent, type Event as NostrEvent } from "nostr-tools";
import {
  fetchApprovedTowerRequest,
  prepareApprovedTowerRequestUrl,
  resolveApprovedTowerTarget,
} from "../agent-chat/tower-transport-runtime";
import type { Nip98SessionBindingEvent } from "../signing/capability-broker";

const ALLOWED_TRANSPORT_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export interface FlightDeckTransportAuthorizerInput {
  targetUrl: string;
  method: string;
  bodyHash?: string;
  stage: "prepare" | "request";
  nip98Event?: Nip98SessionBindingEvent;
}

export interface FlightDeckTransportInput {
  action: string;
  body: Record<string, unknown>;
  subscriptionId: string;
  backendConnectionId?: string | null;
  workspaceId: string;
  botPubkeyHex: string;
  appNpub?: string;
  signal?: AbortSignal;
  isWorkspaceE1Expected?: (workspaceId: string) => boolean;
  authorizeTarget?: (input: FlightDeckTransportAuthorizerInput) => Response | null | Promise<Response | null>;
}

export interface FlightDeckTransportDependencies {
  resolveTarget?: typeof resolveApprovedTowerTarget;
  prepare: typeof prepareApprovedTowerRequestUrl;
  fetch: typeof fetchApprovedTowerRequest;
}

const defaultTransportDependencies: FlightDeckTransportDependencies = {
  resolveTarget: resolveApprovedTowerTarget,
  prepare: prepareApprovedTowerRequestUrl,
  fetch: fetchApprovedTowerRequest,
};

function hasAmbiguousTransportPath(rawUrl: string): boolean {
  const withoutQuery = rawUrl.split(/[?#]/, 1)[0] ?? "";
  const pathPart = withoutQuery.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  return /%(?:2f|5c|2e)|\\|\/\.{1,2}(?:\/|$)|\/\//i.test(pathPart);
}

function classifyFlightDeckTransportRoute(
  relativePath: string,
  method: string,
  boundWorkspaceId: string,
): { allowed: true; targetWorkspaceId: string | null; requiresPolicyAuthorization: boolean } | { allowed: false; error: string } {
  const boundPrefix = `/api/v4/flightdeck-pg/workspaces/${encodeURIComponent(boundWorkspaceId)}`;
  if (relativePath === boundPrefix || relativePath.startsWith(`${boundPrefix}/`)) {
    return { allowed: true, targetWorkspaceId: boundWorkspaceId, requiresPolicyAuthorization: false };
  }
  if (relativePath.startsWith("/api/v4/storage/") && relativePath.length > "/api/v4/storage/".length) {
    return { allowed: true, targetWorkspaceId: null, requiresPolicyAuthorization: false };
  }
  if (relativePath === "/api/v4/flightdeck-pg/service") {
    if (method !== "GET") return { allowed: false, error: "Flight Deck service discovery requires GET" };
    return { allowed: true, targetWorkspaceId: null, requiresPolicyAuthorization: true };
  }
  if (relativePath === "/api/v4/flightdeck-pg/workspaces") {
    if (method !== "GET") return { allowed: false, error: "Flight Deck workspace discovery requires GET" };
    return { allowed: true, targetWorkspaceId: null, requiresPolicyAuthorization: true };
  }
  const match = /^\/api\/v4\/flightdeck-pg\/workspaces\/([^/]+)(\/.*)?$/.exec(relativePath);
  if (match) {
    let decodedWorkspaceId: string;
    try {
      decodedWorkspaceId = decodeURIComponent(match[1]!);
    } catch {
      return { allowed: false, error: "Tower request workspace segment is malformed" };
    }
    if (!decodedWorkspaceId || decodedWorkspaceId === "." || decodedWorkspaceId === ".."
      || decodedWorkspaceId.includes("/") || decodedWorkspaceId.includes("\\")) {
      return { allowed: false, error: "Tower request workspace segment is invalid" };
    }
    const suffix = match[2] ?? "";
    if (decodedWorkspaceId !== boundWorkspaceId && (suffix === "/record-sync" || suffix.startsWith("/record-sync/"))) {
      return { allowed: false, error: "Cross-workspace record-sync transport is forbidden" };
    }
    return {
      allowed: true,
      targetWorkspaceId: decodedWorkspaceId,
      requiresPolicyAuthorization: decodedWorkspaceId !== boundWorkspaceId,
    };
  }
  return { allowed: false, error: "Tower request is outside the allowed Flight Deck and storage routes" };
}

function parseNip98HeaderEvent(authHeader: string): NostrEvent | null {
  const match = /^Nostr\s+(\S+)$/i.exec(authHeader.trim());
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(match[1], "base64").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidate = parsed as Partial<NostrEvent>;
    if (!Array.isArray(candidate.tags) || !candidate.tags.every((tag) => Array.isArray(tag) && tag.every((part) => typeof part === "string"))) {
      return null;
    }
    return candidate as NostrEvent;
  } catch {
    return null;
  }
}

function readUniqueTag(tags: string[][], name: string): { present: boolean; duplicate: boolean; value?: string } {
  const matches = tags.filter((item) => item[0] === name);
  if (matches.length === 0) return { present: false, duplicate: false };
  if (matches.length > 1) return { present: true, duplicate: true };
  return { present: true, duplicate: false, value: matches[0]?.[1] };
}

export async function handleFlightDeckTransport(
  input: FlightDeckTransportInput,
  dependencies: FlightDeckTransportDependencies = defaultTransportDependencies,
): Promise<Response> {
  const rawUrl = typeof input.body.url === "string" ? input.body.url.trim() : "";
  if (!rawUrl) return Response.json({ error: "Tower request URL is required" }, { status: 400 });
  if (hasAmbiguousTransportPath(rawUrl)) {
    return Response.json({ error: "Tower request path is ambiguous" }, { status: 403 });
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return Response.json({ error: "Tower request URL must be an absolute http(s) URL" }, { status: 400 });
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.hash) {
    return Response.json({ error: "Tower request URL is not permitted" }, { status: 403 });
  }
  let headers: Headers;
  try {
    headers = new Headers(input.body.headers as [string, string][] | undefined);
  } catch {
    return Response.json({ error: "Invalid Tower request headers" }, { status: 400 });
  }
  if (url.pathname.endsWith("/events/stream") || headers.get("accept")?.includes("text/event-stream")) {
    return Response.json({ error: "Host CLI transport supports finite responses only" }, { status: 400 });
  }
  const rawMethod = input.body.method;
  const method = rawMethod === undefined || rawMethod === null || rawMethod === "" ? "GET" : rawMethod;
  if (typeof method !== "string" || !ALLOWED_TRANSPORT_METHODS.has(method)) {
    return Response.json({ error: "Unsupported Tower transport method" }, { status: 400 });
  }
  const bounded = input.action === "record_sync_request" || input.body.recordSync === true;
  const context = {
    subscriptionId: input.subscriptionId,
    ...(input.backendConnectionId ? { backendConnectionId: input.backendConnectionId } : {}),
  };
  const signal = bounded ? AbortSignal.any([AbortSignal.timeout(30_000), ...(input.signal ? [input.signal] : [])]) : input.signal;
  let target: string;
  let basePath = "";
  let preparedAlready = false;
  if (dependencies.resolveTarget) {
    try {
      const resolvedTarget = await dependencies.resolveTarget(url, context);
      target = resolvedTarget.target;
      basePath = resolvedTarget.basePath;
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "Approved Tower connection is required" }, { status: 403 });
    }
  } else {
    target = await dependencies.prepare(url, context, signal);
    preparedAlready = true;
  }

  const targetUrl = new URL(target);
  if (basePath && !targetUrl.pathname.startsWith(`${basePath}/`)) {
    return Response.json({ error: "Tower request is outside the allowed Flight Deck and storage routes" }, { status: 403 });
  }
  const relativePath = basePath ? targetUrl.pathname.slice(basePath.length) : targetUrl.pathname;
  let targetWorkspaceId: string | null = null;
  if (bounded) {
    const relativeUrl = new URL(`${relativePath}${targetUrl.search}`, targetUrl.origin);
    if (!permitsRecordSyncTransport(relativeUrl, method, input.workspaceId)) {
      return Response.json({ error: "Invalid bounded record-sync target" }, { status: 403 });
    }
    if (relativePath !== "/api/v4/flightdeck-pg/service") targetWorkspaceId = input.workspaceId;
  } else {
    const route = classifyFlightDeckTransportRoute(relativePath, method, input.workspaceId);
    if (!route.allowed) {
      return Response.json({ error: route.error }, { status: 403 });
    }
    if (route.requiresPolicyAuthorization && !input.authorizeTarget) {
      return Response.json({ error: "Tower request is outside the bound workspace/storage routes" }, { status: 403 });
    }
    targetWorkspaceId = route.targetWorkspaceId;
  }

  const headerWorkspaceId = headers.get("x-flightdeck-pg-workspace-id")?.trim() || null;
  if (targetWorkspaceId && headerWorkspaceId && targetWorkspaceId !== headerWorkspaceId) {
    return Response.json({ error: "Workspace header does not match target workspace route" }, { status: 403 });
  }
  const effectiveWorkspaceId = targetWorkspaceId ?? headerWorkspaceId;
  if (effectiveWorkspaceId && input.isWorkspaceE1Expected?.(effectiveWorkspaceId)) {
    return Response.json({
      error: "Encrypted workspaces are only served to restricted executor sessions",
      code: "unsupported_crypto_capability",
    }, { status: 409 });
  }

  if (input.action === "transport_prepare") {
    if (input.authorizeTarget) {
      const denied = await input.authorizeTarget({ targetUrl: target, method, stage: "prepare" });
      if (denied) return denied;
    }
    const preparedTarget = preparedAlready ? target : await dependencies.prepare(url, context, signal);
    if (preparedTarget !== target && input.authorizeTarget) {
      const rechecked = await input.authorizeTarget({ targetUrl: preparedTarget, method, stage: "prepare" });
      if (rechecked) return rechecked;
    }
    return Response.json({ url: preparedTarget });
  }

  const event = parseNip98HeaderEvent(headers.get("authorization") || "");
  if (!event) {
    return Response.json({ error: "Tower authorization does not match bound actor and exact request" }, { status: 403 });
  }
  if (typeof input.body.bodyBase64 === "string" && input.body.bodyBase64.length > Math.ceil(32 * 1024 * 1024 / 3) * 4) {
    throw new Error("Tower broker request exceeds 32 MiB");
  }
  const bytes = input.body.bodyBase64 == null ? undefined : Buffer.from(String(input.body.bodyBase64), "base64");
  if (bounded) {
    if (!input.appNpub || headers.get("x-flightdeck-pg-app-npub") !== input.appNpub) return Response.json({ error: "Bound record-sync app identity is required" }, { status: 403 });
    if ((bytes?.byteLength ?? 0) > 16_384) return Response.json({ error: "Record-sync command body exceeds limit" }, { status: 413 });
    if (method === "GET" && bytes !== undefined) return Response.json({ error: "Record-sync GET cannot have a body" }, { status: 400 });
    if (method === "POST" && !relativePath.endsWith("/ack") && (bytes?.byteLength ?? 0) !== 0) return Response.json({ error: "Registration requires empty body" }, { status: 400 });
    if (method === "POST" && relativePath.endsWith("/ack")) {
      let intent: Record<string, unknown>;
      try { intent = JSON.parse(bytes?.toString() ?? ""); } catch { return Response.json({ error: "Invalid acknowledgement body" }, { status: 400 }); }
      if (!validRecordSyncAcknowledgement(intent)) return Response.json({ error: "Invalid acknowledgement body" }, { status: 400 });
    }
  }
  const uTag = readUniqueTag(event.tags, "u");
  const methodTag = readUniqueTag(event.tags, "method");
  const payloadTag = readUniqueTag(event.tags, "payload");
  const expectedBodyHash = createHash("sha256").update(bytes ?? Buffer.alloc(0)).digest("hex");
  if (uTag.duplicate || methodTag.duplicate || payloadTag.duplicate
    || !verifyEvent(event) || event.kind !== 27235 || event.pubkey !== input.botPubkeyHex || Math.abs(Date.now() / 1000 - event.created_at) > 60
    || uTag.value !== target || methodTag.value !== method
    || (bounded && method === "POST" && !payloadTag.present)
    || ((bytes !== undefined || payloadTag.present) && payloadTag.value !== expectedBodyHash)) {
    return Response.json({ error: "Tower authorization does not match bound actor and exact request" }, { status: 403 });
  }
  if ((bytes?.byteLength ?? 0) > 32 * 1024 * 1024) throw new Error("Tower broker request exceeds 32 MiB");
  if ((headers.has("host") && headers.get("host") !== targetUrl.host)
    || [...headers.keys()].some((key) => key === "forwarded" || key.startsWith("x-forwarded-"))) {
    return Response.json({ error: "Tower forwarding headers cannot override the approved target" }, { status: 403 });
  }
  if (input.authorizeTarget) {
    const denied = await input.authorizeTarget({
      targetUrl: target,
      method,
      bodyHash: payloadTag.value,
      stage: "request",
      nip98Event: event,
    });
    if (denied) return denied;
  }
  const preparedTarget = preparedAlready ? target : await dependencies.prepare(url, context, signal);
  if (preparedTarget !== target) {
    return Response.json({ error: "Tower transport target changed before execution" }, { status: 403 });
  }
  const transportStarted = performance.now();
  const response = await dependencies.fetch(url, { method, headers, body: bytes, signal }, context);
  const headersReceived = performance.now();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    await response.body?.cancel();
    throw new Error("Host CLI transport rejected a streaming response");
  }
  if (input.action === "record_sync_request") {
    let body: Uint8Array;
    try { body = await readBoundedBody(response, signal ?? AbortSignal.timeout(30_000)); }
    catch (error) {
      if (error instanceof DecodedResponseTooLarge) return Response.json({ error: "record_response_too_large" }, { status: 413 });
      throw error;
    }
    return new Response(body, { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json", "x-wingman-record-headers-ms": String(headersReceived - transportStarted), "x-wingman-record-body-ms": String(performance.now() - headersReceived), ...(response.headers.has("retry-after") ? { "retry-after": response.headers.get("retry-after")! } : {}) } });
  }
  const body = await readTowerResponseBytes(response);
  return Response.json({ status: response.status, headers: [...response.headers], bodyBase64: body?.toString("base64") ?? null });
}
