import type { Event } from "nostr-tools";
import { E1Error, bytesToHex, verifyInviteAnchorEvent } from "../crypto/workspace-e1.ts";
import type { E1GrantTrust } from "../crypto/workspace-e1.ts";
import type { BotKeyRecord } from "../identity/bot-key-store";
import type { WorkspaceE1ExpectationStore } from "../agent-chat/workspace-e1-expectation-store";
import { E1TowerHttpError, WorkspaceE1NStackClient, type E1TowerContext } from "../agent-chat/workspace-e1-nstack-client";
import type { E1PendingInvite, WorkspaceE1PendingInvites } from "../agent-chat/workspace-e1-pending-invite-store";
import { advanceE1PolicyChain } from "../agent-chat/workspace-e1-policy-chain";
import type { WorkspaceE1BrokerCustody } from "./workspace-e1-broker-ops";
import { decodeE1InviteToken, E1InviteTokenError } from "./workspace-e1-invite-token";

/**
 * Owner-authorised out-of-band invite acceptance for a bot recipient (`wm-e1-invite` v1), plus the
 * recovery step that reposts the exact durable RP and installs the bot's own invite grant.
 *
 * Trust comes only from the token pins, verified against the signed IA, and is persisted before any
 * network effect. The token's origin is matched against an existing trusted subscription and is
 * never used as a request target. The invite secret is wiped as soon as the RP is signed.
 */

export class E1InviteRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export interface E1TrustedSubscription {
  backendBaseUrl: string;
  context: E1TowerContext;
}

export interface E1InviteAcceptanceDeps {
  custody: WorkspaceE1BrokerCustody;
  expectations: WorkspaceE1ExpectationStore;
  pendingInvites: WorkspaceE1PendingInvites;
  keyVault: { withKey<T>(record: BotKeyRecord, operation: (secretKey: Uint8Array) => T | Promise<T>): Promise<T> };
  /** Existing subscriptions the owner manages for this bot and workspace (the only transports used). */
  findTrustedSubscriptions: (input: { ownerNpub: string; botNpub: string; workspaceId: string }) => E1TrustedSubscription[];
  createClient?: (context: E1TowerContext) => WorkspaceE1NStackClient;
  nowSeconds?: () => number;
}

export type E1InviteOutcome = { state: "rp_accepted" | "rp_pending"; workspace_uuid: string; anchor_event_id: string };

/** RP refusals that prove the proof will never be accepted (membership, validation, missing anchor). */
function isDefinitiveRefusal(error: unknown): error is E1TowerHttpError {
  return error instanceof E1TowerHttpError && (error.status === 403 || error.status === 404 || error.status === 409 || error.status === 422);
}

function refuse(status: number, code: string, message: string): never {
  throw new E1InviteRefusal(status, code, message);
}

export async function acceptE1Invite(deps: E1InviteAcceptanceDeps, input: { owner: string; bot: BotKeyRecord; inviteToken: string }): Promise<E1InviteOutcome> {
  let token;
  try {
    token = decodeE1InviteToken(input.inviteToken);
  } catch (error) {
    if (error instanceof E1InviteTokenError) refuse(400, error.code, error.message);
    throw error;
  }
  try {
    // Origin binding: only an existing trusted subscription's transport may be used (no SSRF).
    const subscriptions = deps.findTrustedSubscriptions({ ownerNpub: input.owner, botNpub: input.bot.botNpub, workspaceId: token.workspaceId });
    if (subscriptions.length === 0) refuse(404, "invite_subscription_not_found", "No trusted subscription for this bot and workspace");
    if (subscriptions.length > 1) refuse(409, "invite_subscription_ambiguous", "More than one subscription matches this invite");
    const subscription = subscriptions[0]!;
    if (token.towerOrigin && new URL(subscription.backendBaseUrl).origin !== token.towerOrigin) {
      refuse(409, "invite_origin_mismatch", "Invite origin does not match the trusted subscription");
    }
    const workspaceId = token.workspaceId;
    const botPubkeyHex = input.bot.botPubkeyHex;
    if (deps.custody.getStatus(botPubkeyHex, workspaceId).held_epochs.length > 0) {
      refuse(409, "invite_already_installed", "This bot already holds custody for the workspace");
    }
    if (deps.pendingInvites.hasAnchor(workspaceId, token.anchorEventId)) {
      refuse(409, "invite_already_accepted", "This invite was already accepted");
    }
    deps.expectations.markExpectedEncrypted(workspaceId);

    const client = deps.createClient?.(subscription.context) ?? new WorkspaceE1NStackClient(subscription.context);
    // The owner UI admits the bot as a member first; NStack refuses non-members.
    let members: string[];
    try {
      members = (await client.getEncryptionState(workspaceId)).current_member_pubkeys;
    } catch (error) {
      if (error instanceof E1TowerHttpError && (error.status === 403 || error.status === 404)) members = [];
      else throw error;
    }
    if (!members.includes(botPubkeyHex)) refuse(409, "bot_not_workspace_member", "Admit the bot as a workspace member before accepting the invite");

    const anchorEvent = await client.getInviteAnchor(workspaceId, token.anchorEventId);
    const anchor = verifyInviteAnchorEvent(anchorEvent);
    if (anchorEvent.id !== token.anchorEventId || anchor.workspace_uuid !== workspaceId || anchor.inviter_pubkey !== token.inviterPubkey
      || anchorEvent.pubkey !== token.inviterPubkey || anchor.epoch_manifest_digest !== token.epochManifestDigest
      || anchor.key_commitment !== token.keyCommitment) {
      refuse(409, "invite_pin_mismatch", "Invite token pins do not match the signed invite anchor");
    }
    if (anchor.anchor_mode !== "known_recipient" || anchor.recipient_pubkey !== botPubkeyHex) {
      refuse(409, "invite_recipient_mismatch", "Invite anchor is not addressed to this bot");
    }

    const inviteSecretHex = bytesToHex(token.inviteSecret);
    token.inviteSecret.fill(0);
    const { event: rpEvent } = await deps.keyVault.withKey(input.bot, async (botSecretKey) => await deps.custody.signRecipientProof({
      botPubkeyHex, botSecretKey, anchorEvent, inviteSecretHex, boundWorkspaceId: workspaceId,
      nowSeconds: deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000),
    }));

    // Durable BEFORE post: the trusted pin and the exact RP. A persist failure throws and nothing is posted.
    const inserted = deps.pendingInvites.insertPending({
      workspace_uuid: workspaceId,
      bot_pubkey: botPubkeyHex,
      owner_npub: input.owner,
      anchor_event_id: token.anchorEventId,
      inviter_pubkey: token.inviterPubkey,
      epoch_manifest_digest: token.epochManifestDigest,
      key_commitment: token.keyCommitment,
      anchor_event: anchorEvent,
      rp_event: rpEvent,
    });
    if (!inserted) refuse(409, "invite_already_accepted", "This invite was already accepted");
    const state = await postStoredRecipientProof(deps.pendingInvites, client, { workspace_uuid: workspaceId, bot_pubkey: botPubkeyHex, anchor_event_id: token.anchorEventId, rp_event: rpEvent });
    if (state === "rp_refused") {
      const row = deps.pendingInvites.get(workspaceId, botPubkeyHex, token.anchorEventId);
      refuse(409, row?.refusal_code ?? "invite_rp_refused", "NStack refused the recipient proof");
    }
    return { state, workspace_uuid: workspaceId, anchor_event_id: token.anchorEventId };
  } finally {
    token.inviteSecret.fill(0);
  }
}

/** Posts (or reposts) the exact stored RP and records the durable outcome. */
async function postStoredRecipientProof(
  pendingInvites: WorkspaceE1PendingInvites,
  client: WorkspaceE1NStackClient,
  row: Pick<E1PendingInvite, "workspace_uuid" | "bot_pubkey" | "anchor_event_id" | "rp_event">,
): Promise<"rp_accepted" | "rp_pending" | "rp_refused"> {
  try {
    await client.postRecipientProof(row.workspace_uuid, row.rp_event as Event);
    pendingInvites.setState(row.workspace_uuid, row.bot_pubkey, row.anchor_event_id, "rp_accepted");
    return "rp_accepted";
  } catch (error) {
    if (isDefinitiveRefusal(error)) {
      pendingInvites.setState(row.workspace_uuid, row.bot_pubkey, row.anchor_event_id, "rp_refused", error.code);
      return "rp_refused";
    }
    return "rp_pending"; // lost ack / transport failure: the exact RP is reposted by recovery
  }
}

/** Trust for installing the bot's own invite grant, built only from the durable verified pin. */
export function inviteTrustFromPin(pin: E1PendingInvite): E1GrantTrust {
  return {
    kind: "invite",
    pin: { inviter_pubkey: pin.inviter_pubkey, anchor_event_id: pin.anchor_event_id, key_commitment: pin.key_commitment },
    anchorEvent: pin.anchor_event,
    recipientProofEvent: pin.rp_event,
  };
}

/**
 * Recovery inside the subscription poll: repost any `rp_pending` exact RP first, then install the
 * bot's own invite grant for `rp_accepted` pins while custody has no keys for the workspace.
 */
export async function recoverPendingInvites(input: {
  pendingInvites: WorkspaceE1PendingInvites;
  custody: WorkspaceE1BrokerCustody;
  expectations: WorkspaceE1ExpectationStore;
  client: WorkspaceE1NStackClient;
  workspaceId: string;
  botPubkeyHex: string;
  /** Owner of the polling subscription; only that owner's accepted invites are recovered (L2). */
  ownerNpub: string;
  installAllowed: boolean;
  withBotSecretKey: <T>(fn: (secretKey: Uint8Array) => Promise<T>) => Promise<T>;
}): Promise<void> {
  for (const row of input.pendingInvites.listActive(input.workspaceId, input.botPubkeyHex, input.ownerNpub)) {
    let state = row.state;
    if (state === "rp_pending") state = await postStoredRecipientProof(input.pendingInvites, input.client, row);
    if (state !== "rp_accepted" || !input.installAllowed) continue;
    if (input.custody.getStatus(input.botPubkeyHex, input.workspaceId).held_epochs.length > 0) {
      input.pendingInvites.setState(row.workspace_uuid, row.bot_pubkey, row.anchor_event_id, "installed");
      continue;
    }
    const [grants, events] = await Promise.all([input.client.listRecipientGrants(input.workspaceId), input.client.getEncryptionStateEvents(input.workspaceId)]);
    // Bootstrap against the policy the signed anchor names (IA[8]), never the latest head: the
    // workspace may have fenced or rolled since the invite. The chain walk below then catches up.
    const anchorPolicyId = verifyInviteAnchorEvent(row.anchor_event).policy_digest;
    const policyEvent = events.policies.find((event) => event.id === anchorPolicyId);
    if (!policyEvent) continue;
    for (const grantEvent of grants) {
      try {
        await input.withBotSecretKey(async (botSecretKey) => await input.custody.installWorkspaceGrant({
          botPubkeyHex: input.botPubkeyHex, botSecretKey, grantEvent, epochEvents: events.epochs, policyEvent,
          trust: inviteTrustFromPin(row), boundWorkspaceId: input.workspaceId,
        }));
      } catch (error) {
        if (error instanceof E1Error) continue; // not this invite's grant, or not yet verifiable
        throw error;
      }
      // A walk that stops early keeps the steps custody verified; the next poll resumes from there.
      const chain = await advanceE1PolicyChain({
        custody: input.custody, workspaceId: input.workspaceId, botPubkeyHex: input.botPubkeyHex,
        policies: events.policies, epochs: events.epochs, loadGrants: async () => grants, withBotSecretKey: input.withBotSecretKey,
      });
      const status = input.custody.getStatus(input.botPubkeyHex, input.workspaceId);
      if (status.mode === "encrypted_active" || status.mode === "encrypted_paused") {
        input.expectations.markVerified({
          workspace_uuid: input.workspaceId, mode: status.mode, policy_generation: status.policy_generation,
          policy_event_id: chain.headPolicyEventId ?? policyEvent.id, active_epoch: status.active_epoch,
        });
      }
      input.pendingInvites.setState(row.workspace_uuid, row.bot_pubkey, row.anchor_event_id, "installed");
      break;
    }
  }
}
