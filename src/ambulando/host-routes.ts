import { canonicalJson } from "./canonical-json";
import { resolve, sep } from "node:path";
import { object, npub, uuid, type JsonRecord } from "../app-data/client";
import type { RequestAuthContext } from "../auth/request-context";
import {
  resolveOwnerAccess,
  DelegationScopes,
} from "../auth/delegation-access";
import type { WorkspaceDelegationRecord } from "../storage/workspace-delegation-store";
import type { AppConsumerHost } from "./host";
import {
  configurationKey,
  validateConfiguration,
  type AppConsumerConfigurationStore,
  type AppConsumerConfiguration,
} from "./host-store";
import type { AppConsumerEnrollment } from "./enrollment";

export interface AppConsumerRouteAccess {
  delegation: (
    owner: string,
    subject: string,
    scope?: string,
  ) => WorkspaceDelegationRecord | null;
  directory: (profileId: string) => string | null;
  enrollment: AppConsumerEnrollment;
}
/** Existing verified delegation scopes constrain every actual bound resource; unknown scope dimensions fail closed. */
export function allowsConsumer(
  delegation: WorkspaceDelegationRecord | null,
  value: AppConsumerConfiguration,
  directory: string | null,
): boolean {
  const filters = delegation?.resourceFilters;
  if (!filters) return true;
  for (const [values, target] of [
    [filters.agentIds, value.profileId],
    [filters.workspaceIds, value.binding.workspaceId],
    [filters.appIds, value.binding.appNpub],
  ] as const) {
    if (values?.length && !values.includes(target)) return false;
  }
  if (
    filters.scopeIds?.length ||
    filters.triggerIds?.length ||
    filters.wappIds?.length
  )
    return false;
  const roots = [
    ...(filters.pathPrefixes ?? []),
    ...(filters.projectRoots ?? []),
    ...(filters.appRoots ?? []),
  ];
  if (
    roots.length &&
    (!directory ||
      !roots.some(
        (root) =>
          resolve(directory) === resolve(root) ||
          resolve(directory).startsWith(resolve(root) + sep),
      ))
  )
    return false;
  return true;
}

export async function handleAppConsumerRoute(
  request: Request,
  url: URL,
  method: string,
  auth: RequestAuthContext,
  host: AppConsumerHost,
  store: AppConsumerConfigurationStore,
  access: AppConsumerRouteAccess,
): Promise<Response | null> {
  const alias = url.pathname.match(
    /^\/api\/owners\/([^/]+)\/app-consumers\/(.*)$/,
  );
  if (!alias && !url.pathname.startsWith("/api/app-consumers/")) return null;
  try {
    if (!auth.npub)
      return Response.json(
        { code: "consumer_owner_required" },
        { status: 403 },
      );
    const owner = npub(alias ? decodeURIComponent(alias[1]!) : auth.npub),
      path = alias
        ? alias[2]!
        : url.pathname.slice("/api/app-consumers/".length);
    if (auth.capabilitySessionId)
      return Response.json(
        { code: "consumer_owner_required" },
        { status: 403 },
      );
    const resolved = resolveOwnerAccess(
      auth,
      owner,
      access.delegation,
      method === "GET"
        ? DelegationScopes.SessionsRead
        : DelegationScopes.SessionsManage,
    );
    if (!resolved)
      return Response.json(
        { code: "consumer_owner_access_denied" },
        { status: 403 },
      );
    const allowed = (value: AppConsumerConfiguration) =>
      value.ownerNpub === owner &&
      allowsConsumer(
        resolved.delegation,
        value,
        access.directory(value.profileId),
      );
    if (path === "targets" && method === "GET") {
      if (resolved.selfAccess) return Response.json(host.targets(owner));
      const configurations = store.list().filter(allowed);
      return Response.json({ configurations, preapprovedOnly: true });
    }
    let body: JsonRecord = {};
    if (method !== "GET") {
      const text = await request.text();
      if (Buffer.byteLength(text) > 32768)
        return Response.json(
          { code: "consumer_request_limit" },
          { status: 413 },
        );
      body = object(JSON.parse(text));
    }
    if (path === "enrollment/plan" && method === "POST") {
      const candidate = object(
        body.configuration,
      ) as unknown as AppConsumerConfiguration;
      if (candidate.ownerNpub !== owner || !allowed(candidate))
        return Response.json(
          { code: "consumer_resource_denied" },
          { status: 403 },
        );
      return Response.json(access.enrollment.plan(owner, body));
    }
    if (path === "enrollment/approve" && method === "POST") {
      const signer = auth.signerNpub ?? auth.actorNpub ?? auth.npub;
      if (!resolved.selfAccess || signer !== owner)
        return Response.json(
          { code: "consumer_owner_step_up_required" },
          { status: 403 },
        );
      return Response.json(access.enrollment.approve(owner, body));
    }
    if (!/^[a-f0-9-]{36}$/.test(path))
      return Response.json({ code: "not_found" }, { status: 404 });
    const id = uuid(path),
      existing = store.get(id);
    if (existing && !allowed(existing))
      return Response.json({ code: "unavailable" }, { status: 404 });
    if (method === "GET")
      return Response.json({
        configuration: existing,
        revision: store.revision(id),
        status: host.status(id),
      });
    if (method !== "PUT")
      return Response.json({ code: "method_not_allowed" }, { status: 405 });
    const value = validateConfiguration(
      object(body.configuration) as unknown as AppConsumerConfiguration,
    );
    if (value.subscriptionId !== id || !allowed(value))
      return Response.json(
        { code: "consumer_resource_denied" },
        { status: 403 },
      );
    if (
      !resolved.selfAccess &&
      (!existing || configurationKey(existing) !== configurationKey(value))
    )
      return Response.json(
        { code: "consumer_preapproved_binding_required" },
        { status: 403 },
      );
    const payload = canonicalJson([
      value,
      npub(body.workspaceOwnerNpub),
      body.expectedRevision,
    ]);
    host.configure(value, npub(body.workspaceOwnerNpub), {
      expectedRevision: body.expectedRevision as number,
      operationId: uuid(body.operationId),
      payload,
    });
    return Response.json(
      {
        configuration: store.get(id),
        revision: store.revision(id),
        status: host.status(id),
      },
      { status: 202 },
    );
  } catch (error) {
    return Response.json(
      {
        code:
          error instanceof Error
            ? error.message
            : "consumer_configuration_failed",
      },
      { status: 409 },
    );
  }
}
