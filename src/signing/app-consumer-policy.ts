import { inventoryQueryAllowed } from "../app-data/manifest-inventory";
import {
  appDataSigningTarget,
  appDataAuthoritySigningTarget,
} from "./app-data-binding";
import type { AppRuntimeBinding } from "../app-data/client";
import type { SessionCapabilityPolicy } from "./capability-broker";

export const APP_CONSUMER_ROLE = "app-consumer-service";
export function appConsumerPolicy(
  binding: AppRuntimeBinding,
  callsPerMinute: number,
): SessionCapabilityPolicy {
  if (
    !binding.channelId ||
    !Number.isInteger(callsPerMinute) ||
    callsPerMinute < 1 ||
    callsPerMinute > 600
  )
    throw new Error("Explicit bounded service signing scope required");
  return {
    operations: ["nip98.sign", "nostr.sign"],
    appDataBindings: [binding],
    maxCallsPerMinute: callsPerMinute,
    nip98: {
      origins: [binding.origin],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      pathPrefixes: [],
      targets: [
        appDataSigningTarget(binding),
        appDataAuthoritySigningTarget(binding),
      ],
      requireBodyHashMethods: ["POST", "PUT", "PATCH", "DELETE"],
    },
    nostr: { kinds: [33358], maxContentBytes: 65536, maxTags: 16 },
  };
}
export function appConsumerNip98Refusal(
  metadata: Record<string, unknown> | undefined,
  url: URL,
  method: string,
): string | null {
  const service = metadata?.role === APP_CONSUMER_ROLE;
  if (
    !service &&
    (!metadata?.ambulandoFreshBinding || !url.pathname.startsWith("/api/v5/"))
  )
    return null;
  const binding = metadata?.ambulandoFreshBinding as
    | AppRuntimeBinding
    | undefined;
  if (!binding || url.origin !== binding.origin)
    return "App consumer origin changed";
  const core = `/api/v5/workspaces/${binding.workspaceId}`;
  if (
    method === "GET" &&
    [`${core}/authority`, `${core}/capabilities`].includes(url.pathname) &&
    !url.search
  )
    return null;
  const base = `${core}/apps/${binding.appNpub}`;
  if (!url.pathname.startsWith(base + "/"))
    return "App consumer namespace changed";
  const suffix = url.pathname.slice(base.length);
  if (suffix === "/manifests" && inventoryQueryAllowed(url, method)) return null;
  if (
    !/^(?:\/capabilities|\/sync|\/batch|\/resources\/(?:graph|transaction|[a-f0-9-]{36}\/grants)|\/tables\/[a-z][a-z0-9_]{0,62}\/(?:query|rows\/[a-zA-Z0-9_-]{1,128}(?:\/objects(?:\/[a-f0-9-]{36})?|\/history|\/edit-sessions(?:\/acquire|\/[a-f0-9-]{36}\/(?:renew|release))?)?))$/.test(
      suffix,
    )
  )
    return "App consumer route is outside data operations";
  if (
    url.search &&
    (!suffix.endsWith("/history") ||
      [...url.searchParams.keys()].some(
        (key) => !["after_version", "limit"].includes(key),
      ))
  )
    return "App consumer query is outside data operations";
  return null;
}
export function appConsumerEventRefusal(
  metadata: Record<string, unknown> | undefined,
  kind: number,
  tags: string[][],
): string | null {
  const service = metadata?.role === APP_CONSUMER_ROLE;
  if (!service && (!metadata?.ambulandoFreshBinding || kind !== 33358))
    return null;
  const binding = metadata?.ambulandoFreshBinding as
    | AppRuntimeBinding
    | undefined;
  if (!binding || kind !== 33358)
    return "App consumer event kind is outside scope";
  for (const [key, value] of [
    ["workspace_id", binding.workspaceId],
    ["app_npub", binding.appNpub],
    ["channel_id", binding.channelId],
  ] as const) {
    const found = tags.filter((tag) => tag[0] === key);
    if (found.length !== 1 || found[0]!.length !== 2 || found[0]![1] !== value)
      return "App consumer event context is outside scope";
  }
  const purpose = tags.filter((tag) => tag[0] === "purpose");
  if (
    purpose.length &&
    (purpose.length !== 1 ||
      purpose[0]!.length !== 2 ||
      ![
        "ambulando_agent_activity_v1",
        "ambulando_agent_commentary_v1",
        "ambulando_comment_v1",
      ].includes(purpose[0]![1]!))
  )
    return "App consumer event purpose is outside scope";
  return null;
}
