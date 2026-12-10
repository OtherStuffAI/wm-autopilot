import { resolveTowerRequestConnection, type TowerRequestContext } from "./tower-request-context";
export type { TowerRequestContext } from "./tower-request-context";
import { TowerTransport, type TowerTransportDependencies } from "./tower-transport";
import { effectiveTowerEndpoint, normalizeTowerTransport } from "./tower-transport-config";
import type { BackendConnectionRecord, WorkspaceSubscriptionRecord } from "./types";

const transports = new Map<string, { fingerprint: string; transport: TowerTransport }>();

interface TowerTransportRuntimeOverrides {
  connection?: (id: string) => BackendConnectionRecord | null;
  subscription?: (id: string) => WorkspaceSubscriptionRecord | null;
  transportDeps?: TowerTransportDependencies;
}

let runtimeOverrides: TowerTransportRuntimeOverrides | null = null;

export function setTowerTransportRuntimeForTests(overrides: TowerTransportRuntimeOverrides | null): void {
  for (const entry of transports.values()) entry.transport.close();
  transports.clear();
  runtimeOverrides = overrides;
}

export function transportForConnection(record: BackendConnectionRecord): TowerTransport {
  const config = normalizeTowerTransport(record.transport, record.backendBaseUrl);
  const fingerprint = JSON.stringify([record.backendBaseUrl, config]);
  const previous = transports.get(record.backendConnectionId);
  if (previous?.fingerprint === fingerprint) return previous.transport;
  previous?.transport.close();
  const transport = new TowerTransport(record.backendBaseUrl, config, runtimeOverrides?.transportDeps);
  transports.set(record.backendConnectionId, { fingerprint, transport });
  return transport;
}

async function lookup(input: string | URL, context: TowerRequestContext, requireApproved = false): Promise<TowerTransport | null> {
  const url = new URL(input);
  if (!context.backendConnectionId && !context.subscriptionId) {
    if (requireApproved) throw new Error("Approved Tower connection is required");
    if (url.hostname.endsWith(".fips")) throw new Error("FIPS destination has no approved Tower connection");
    return null;
  }
  const stores = runtimeOverrides?.connection && runtimeOverrides?.subscription
    ? { connection: runtimeOverrides.connection, subscription: runtimeOverrides.subscription }
    : await Promise.all([
      import("./backend-connection-store"), import("./workspace-subscription-store"),
    ]).then(([{ backendConnectionStore }, { workspaceSubscriptionStore }]) => ({
      connection: (id: string) => backendConnectionStore.getById(id),
      subscription: (id: string) => workspaceSubscriptionStore.getBySubscriptionId(id),
    }));
  const record = resolveTowerRequestConnection(context, stores);
  if (!record) {
    if (requireApproved) throw new Error("Approved Tower connection is required");
    if (url.hostname.endsWith(".fips")) throw new Error("FIPS destination has no approved Tower connection");
    return null;
  }
  const transport = transportForConnection(record);
  transport.target(url);
  return transport;
}

function verifyTransportNip98Target(transport: TowerTransport, input: string | URL, init: RequestInit): void {
  const actual = transport.target(input).toString();
  const auth = new Headers(init.headers).get("authorization");
  if (!auth) return;
  let target: unknown;
  try {
    const event = JSON.parse(Buffer.from(auth.replace(/^Nostr\s+/i, ""), "base64").toString());
    target = event.tags.find((tag: unknown[]) => tag[0] === "u")?.[1];
  } catch { throw new Error("Invalid NIP-98 authorization for Tower FIPS request"); }
  if (target !== actual) throw new Error("Tower transport changed or NIP-98 target differs from approved request");
}

export async function resolveApprovedTowerTarget(
  input: string | URL,
  context: TowerRequestContext,
): Promise<{ target: string; basePath: string }> {
  const transport = (await lookup(input, context, true))!;
  const target = transport.target(input).toString();
  const basePath = new URL(effectiveTowerEndpoint(transport.config)).pathname.replace(/\/+$/, "");
  return { target, basePath };
}

export async function prepareApprovedTowerRequestUrl(
  input: string | URL,
  context: TowerRequestContext,
  signal?: AbortSignal,
): Promise<string> {
  const transport = (await lookup(input, context, true))!;
  return (await transport.prepare(input, signal)).toString();
}

export async function fetchApprovedTowerRequest(
  input: string | URL,
  init: RequestInit = {},
  context: TowerRequestContext = {},
): Promise<Response> {
  const transport = (await lookup(input, context, true))!;
  verifyTransportNip98Target(transport, input, init);
  return transport.fetch(input, init);
}

export async function prepareTowerRequestUrl(input: string | URL, context: TowerRequestContext = {}, signal?: AbortSignal): Promise<string> {
  const transport = await lookup(input, context);
  return transport ? (await transport.prepare(input, signal)).toString() : input.toString();
}

export async function fetchTowerRequest(input: string | URL, init: RequestInit = {}, context: TowerRequestContext = {}): Promise<Response> {
  const transport = await lookup(input, context);
  if (!transport) return fetch(input, init);
  verifyTransportNip98Target(transport, input, init);
  return transport.fetch(input, init);
}
