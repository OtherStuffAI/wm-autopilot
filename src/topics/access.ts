import { cohortId, TopicsRefusal, type TopicsConfig } from "./config";
import { TopicsRequestError, type Json, type TopicsTransport } from "./transport";

export type AccessLevel = "grants_verified" | "server_enforced";
export interface AccessResult {
  level: AccessLevel;
  viewerNpub: string;
  role: "owner" | "agent";
  channelName: string | null;
  note?: string;
}

const root = (workspaceId: string) => `/api/v4/flightdeck-pg/workspaces/${encodeURIComponent(workspaceId)}`;

async function listAll(transport: TopicsTransport, pathname: string, key: string): Promise<Json[]> {
  const rows: Json[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const body = await transport.request("GET", `${pathname}?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!Array.isArray(body[key]) || body.partial === true || body.complete === false) throw new TopicsRefusal("access_unverifiable", `Incomplete ${key} listing.`);
    rows.push(...body[key]);
    cursor = body.next_cursor;
    if (!cursor) {
      if (body.has_more === true) throw new TopicsRefusal("access_unverifiable", `Incomplete ${key} listing.`);
      return rows;
    }
    if (seen.has(cursor) || body[key].length === 0) throw new TopicsRefusal("access_unverifiable", `Invalid ${key} pagination cursor.`);
    seen.add(cursor);
  }
  throw new TopicsRefusal("access_unverifiable", `Too many ${key} pages.`);
}

const memberNpub = (m: Json): string | undefined => m.actor?.npub ?? m.npub;
const memberId = (m: Json): string | undefined => m.actor?.actor_id ?? m.actor?.id ?? m.actor_id ?? m.id;

/** Checks that need no network: the configured workspace and the viewer's place in the cohort. */
export function checkLocalAccess(config: TopicsConfig, contextWorkspaceId: string | null, viewerNpub: string | null): "owner" | "agent" {
  if (!contextWorkspaceId || contextWorkspaceId.toLowerCase() !== config.workspaceId.toLowerCase()) {
    throw new TopicsRefusal("outside_workspace", "The topic index is private to the owner's own workspace; this session is not in it.");
  }
  if (!viewerNpub) throw new TopicsRefusal("identity_unknown", "The viewer identity could not be established from the session capability.");
  if (viewerNpub === config.ownerNpub) return "owner";
  if (viewerNpub === config.agentNpub) return "agent";
  throw new TopicsRefusal("viewer_not_in_cohort", "Only the workspace owner and the assigned Chief of Staff may use the topic index.");
}

/**
 * Owner-only access gate. The viewer must be the configured owner or assigned Chief of Staff, the workspace must be the
 * configured one, and the cohort channel must carry the cohort metadata. Channel grants are verified exactly when the viewer
 * may read them; otherwise the server's own row enforcement is the boundary and the level says so.
 */
export async function verifyTopicsAccess(input: {
  transport: TopicsTransport;
  config: TopicsConfig;
  contextWorkspaceId: string | null;
  viewerNpub: string | null;
}): Promise<AccessResult> {
  const { transport, config, contextWorkspaceId, viewerNpub } = input;
  const role = checkLocalAccess(config, contextWorkspaceId, viewerNpub);
  const base = root(config.workspaceId);
  const channelRes = await transport.request("GET", `${base}/channels/${encodeURIComponent(config.channelId)}`).catch((error) => {
    if (error instanceof TopicsRequestError && [401, 403, 404].includes(error.status)) throw new TopicsRefusal("access_lost", "The cohort channel is no longer readable by this identity.");
    throw error;
  });
  const channel = channelRes.channel ?? {};
  const meta = channel.metadata?.chief_of_staff ?? {};
  if (channel.id !== config.channelId || channel.workspace_id !== config.workspaceId || channel.deleted_at || channel.archived_at
    || channel.metadata?.system_key !== "ambulando.chief_of_staff.ontology" || meta.kind !== "ontology_cohort" || meta.cohort_kind !== "owner_agent_private"
    || meta.cohort_id !== cohortId(config.ownerNpub, config.agentNpub, config.assignmentEpoch)) {
    throw new TopicsRefusal("not_cohort_channel", "The configured channel is not this owner and Chief of Staff's private index cohort for the configured epoch.");
  }
  const members = await listAll(transport, `${base}/members`, "members");
  const owners = members.filter((m) => memberNpub(m) === config.ownerNpub);
  const agents = members.filter((m) => memberNpub(m) === config.agentNpub);
  if (owners.length !== 1 || agents.length !== 1 || config.ownerNpub === config.agentNpub) throw new TopicsRefusal("access_unverifiable", "Owner and Chief of Staff must be distinct current workspace members.");
  const ownerId = memberId(owners[0]!);
  const agentId = memberId(agents[0]!);

  let grants: Json[];
  try {
    const body = await transport.request("GET", `${base}/channels/${encodeURIComponent(config.channelId)}/grants`);
    if (!Array.isArray(body.grants) || body.partial === true || body.complete === false || body.has_more === true || body.next_cursor) throw new TopicsRefusal("access_unverifiable", "Incomplete channel grants.");
    grants = body.grants;
  } catch (error) {
    if (error instanceof TopicsRequestError && error.status === 403) {
      return { level: "server_enforced", viewerNpub: viewerNpub!, role, channelName: channel.name ?? null, note: "channel grants are not readable by this identity; the server enforces row access" };
    }
    throw error;
  }
  const seen = new Set<string>();
  for (const grant of grants) {
    const principalId = grant.principal?.actor_id ?? grant.principal?.id ?? grant.principal_id;
    const actorGrant = (grant.principal_type === "actor" || grant.principal_type === "person") && (grant.stored_principal_type ?? "actor") === "actor";
    if (!actorGrant || !principalId || seen.has(principalId) || (principalId !== ownerId && principalId !== agentId)) {
      throw new TopicsRefusal("channel_not_private", "The cohort channel grants access beyond the owner and assigned Chief of Staff.");
    }
    if (!Array.isArray(grant.permissions) || !grant.permissions.includes("channel.read")) throw new TopicsRefusal("access_unverifiable", "A cohort grant lacks channel.read.");
    seen.add(principalId);
  }
  if (!ownerId || !agentId || !seen.has(ownerId) || !seen.has(agentId)) throw new TopicsRefusal("access_lost", "The owner or Chief of Staff grant on the cohort channel is missing.");
  return { level: "grants_verified", viewerNpub: viewerNpub!, role, channelName: channel.name ?? null };
}
