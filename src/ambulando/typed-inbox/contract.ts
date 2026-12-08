import { AppDataError, type JsonRecord } from "../../app-data/client";

/** Pinned reviewed typed Inbox profile (android `ambulando-typed-inbox-v1.json`, profile version 3). */
export const TYPED_INBOX_CONTRACT = "org.ambulando.typed-inbox.v1";
export const TYPED_INBOX_MANIFEST_VERSION = "3";
export const TYPED_INBOX_MANIFEST_SHA256 =
  "45e24eefaab6f24fc589305d70531112219c2b22a18248d0bbec7d05f65900ab";
export const TYPED_INBOX_SYSTEM_KEY = "ambulando.inbox";

export const TYPED_INBOX_TABLES = [
  "inbox_bindings",
  "capture_items",
  "capture_preparations",
  "capture_proposals",
  "proposal_options",
  "capture_selections",
  "capture_handoffs",
] as const;
/** Only these tables take `comment.create`; every other table is a human table the agent must never write. */
export const TYPED_INBOX_PRODUCER_TABLES: ReadonlySet<string> = new Set([
  "capture_preparations",
  "capture_proposals",
  "proposal_options",
]);

export const TYPED_INBOX_OWNER_PERMISSIONS = [
  "channel.read",
  "channel.write",
  "channel.manage",
  "channel.grants.read",
  "channel.grants.manage",
] as const;
/**
 * Exact reviewed assigned-agent bundle. `channel.grants.read` is the narrow ACL-metadata read the agent needs to verify
 * the channel's privacy; it never holds `channel.write`, `channel.manage` or `channel.grants.manage`.
 */
export const TYPED_INBOX_COS_PERMISSIONS = [
  "channel.read",
  "comment.create",
  "channel.grants.read",
] as const;

export interface TypedInboxChannel {
  channelId: string;
  ownerNpub: string;
}

/**
 * Recognizes the owner's typed Inbox channel from its metadata alone. Returns null for every ordinary channel,
 * so ordinary typed chat is never claimed. Authority is established separately by `verifyTypedInboxGrants`.
 */
export function typedInboxChannel(channel: unknown): TypedInboxChannel | null {
  if (!channel || typeof channel !== "object" || Array.isArray(channel))
    return null;
  const value = channel as JsonRecord;
  if (value.kind !== "channel" || typeof value.id !== "string") return null;
  const metadata = value.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
    return null;
  const meta = metadata as JsonRecord;
  if (meta.system_key !== TYPED_INBOX_SYSTEM_KEY) return null;
  const inbox = meta.personal_inbox;
  if (!inbox || typeof inbox !== "object" || Array.isArray(inbox)) return null;
  const owner = (inbox as JsonRecord).owner_npub;
  if (
    (inbox as JsonRecord).schema_version !== 1 ||
    typeof owner !== "string" ||
    !owner.startsWith("npub1")
  )
    return null;
  return { channelId: value.id, ownerNpub: owner };
}

/** True when `authorNpub` is the owner of the typed Inbox channel `channelId`; ordinary channels and other authors are never matched. */
export function isOwnerInboxMessage(
  channel: unknown,
  channelId: string,
  authorNpub: string | null | undefined,
): boolean {
  const inbox = typedInboxChannel(channel);
  return Boolean(inbox && inbox.channelId === channelId && authorNpub && inbox.ownerNpub === authorNpub);
}

function samePermissions(
  actual: unknown,
  expected: readonly string[],
): boolean {
  if (!Array.isArray(actual) || actual.some((p) => typeof p !== "string"))
    return false;
  const set = new Set(actual as string[]);
  return (
    set.size === actual.length &&
    set.size === expected.length &&
    expected.every((permission) => set.has(permission))
  );
}

/**
 * Strict authority check over the channel's grant bundles: exactly the owner's reviewed bundle and the agent's
 * reviewed bundle, no group, no other principal, no extra or missing permission. Anything else refuses.
 */
export function verifyTypedInboxGrants(input: {
  grants: unknown;
  ownerNpub: string;
  agentNpub: string;
}): { ownerActorId: string; agentActorId: string } {
  const refuse = (): never => {
    throw new AppDataError("typed_inbox_grants_invalid");
  };
  const grants = input.grants;
  if (!Array.isArray(grants) || grants.length !== 2) return refuse();
  let ownerActorId: string | null = null;
  let agentActorId: string | null = null;
  for (const entry of grants) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return refuse();
    const grant = entry as JsonRecord;
    const principal = grant.principal as JsonRecord | undefined;
    if (
      grant.principal_type !== "person" ||
      !principal ||
      principal.type !== "person" ||
      typeof principal.npub !== "string" ||
      typeof principal.actor_id !== "string"
    )
      return refuse();
    if (principal.npub === input.ownerNpub) {
      if (!samePermissions(grant.permissions, TYPED_INBOX_OWNER_PERMISSIONS))
        return refuse();
      if (ownerActorId) return refuse();
      ownerActorId = principal.actor_id;
    } else if (principal.npub === input.agentNpub) {
      if (
        !samePermissions(grant.permissions, TYPED_INBOX_COS_PERMISSIONS)
      )
        return refuse();
      if (agentActorId) return refuse();
      agentActorId = principal.actor_id;
    } else return refuse();
  }
  if (!ownerActorId || !agentActorId || ownerActorId === agentActorId)
    return refuse();
  return { ownerActorId, agentActorId };
}
