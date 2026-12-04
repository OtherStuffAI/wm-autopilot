import { nip19 } from "nostr-tools";
interface AppDataSigningTarget {
  origin: string;
  methods: string[];
  pathPrefixes: string[];
  requireBodyHashMethods?: string[];
  exactPaths?: Array<{ path: string; methods: string[] }>;
}

/** Operator-approved data namespace; independent of the app carrying chat traffic. */
export interface AppDataBinding {
  workspaceId: string;
  appNpub: string;
  origin: string;
}

export function validateAppDataBinding(binding: AppDataBinding): AppDataBinding {
  if (!binding || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(binding.workspaceId)) {
    throw new Error("App Data binding requires a canonical workspace UUID");
  }
  const decoded = nip19.decode(binding.appNpub);
  if (decoded.type !== "npub" || nip19.npubEncode(decoded.data) !== binding.appNpub) {
    throw new Error("App Data binding requires a canonical app npub");
  }
  const url = new URL(binding.origin);
  if (url.origin !== binding.origin || url.username || url.password || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("App Data binding requires an exact backend origin");
  }
  return { workspaceId: binding.workspaceId, appNpub: binding.appNpub, origin: binding.origin };
}

export function appDataSigningTarget(binding: AppDataBinding): AppDataSigningTarget {
  const checked = validateAppDataBinding(binding);
  return {
    origin: checked.origin,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    pathPrefixes: [`/api/v5/workspaces/${checked.workspaceId}/apps/${checked.appNpub}`],
    requireBodyHashMethods: ["POST", "PUT", "PATCH", "DELETE"],
  };
}

/** Read-only neutral authority needed to validate app actors; never grants management or installation. */
export function appDataAuthoritySigningTarget(binding: AppDataBinding): AppDataSigningTarget {
  const checked = validateAppDataBinding(binding);
  return { origin: checked.origin, methods: ["GET"], pathPrefixes: [], exactPaths: [
    { path: `/api/v5/workspaces/${checked.workspaceId}/authority`, methods: ["GET"] },
    { path: `/api/v5/workspaces/${checked.workspaceId}/capabilities`, methods: ["GET"] },
  ] };
}

/** Reject ambiguous wire paths before URL normalization can erase traversal. */
export function invalidAppDataSigningUrl(raw: string): boolean {
  if (!/\/api\/v5(?:\/|%|\\|$)/i.test(raw)) return false;
  const withoutQuery = raw.split(/[?#]/, 1)[0]!;
  return /%|\\|\/\.{1,2}(?:\/|$)|\/\//.test(withoutQuery.replace(/^[a-z]+:\/\/[^/]+/i, ""));
}

/** Recheck operator approval on every signing call, including already-issued bearers. */
export function createAppDataBindingAuthorizer(registry: {
  list(): Array<{ enabled: boolean; assignments: { profileIds: string[]; workspaceIds: string[] }; appDataBindings?: AppDataBinding[] }>;
}): (binding: AppDataBinding, profileId: string | null) => boolean {
  return (binding, profileId) => Boolean(profileId && registry.list().some(policy => policy.enabled
    && policy.assignments.profileIds.includes(profileId)
    && policy.assignments.workspaceIds.includes(binding.workspaceId)
    && policy.appDataBindings?.some(current => current.workspaceId === binding.workspaceId
      && current.appNpub === binding.appNpub && current.origin === binding.origin)));
}
