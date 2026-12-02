import type { Event } from "nostr-tools";
import { E1_ERROR_CODES, E1Error } from "../crypto/workspace-e1.ts";
import type { E1GrantTrust } from "../crypto/workspace-e1.ts";
import type { WorkspaceE1ExpectationStore } from "../agent-chat/workspace-e1-expectation-store";
import type { BotKeyRecord } from "../identity/bot-key-store";
import type { WorkspaceE1BrokerCustody } from "./workspace-e1-broker-ops";
import { acceptE1Invite, E1InviteRefusal, inviteTrustFromPin, type E1InviteAcceptanceDeps } from "./workspace-e1-invite-acceptance";

/**
 * Trusted control plane for E1 key custody (ENC-04 F8).
 *
 * Grant install, policy application, recipient proofs and locks change what the bot can decrypt or
 * which trust pins it accepts. They are owner-authorized platform operations, never model tools:
 * the caller is an authenticated owner principal resolved by the route layer, the bot must belong
 * to that owner, and successful installs establish the sticky encrypted expectation.
 */

export const WORKSPACE_E1_CONTROL_PREFIX = "/api/workspace-encryption/control/";

export interface WorkspaceE1ControlPrincipal {
  ownerNpub: string;
  /**
   * "owner": the owner's own cookie/NIP-98 (trusted fixture path; may supply explicit trust).
   * "delegated": an owner-space delegate (e.g. a broker-signed controller); it may only establish
   * trust through out-of-band invite acceptance and install from the stored verified pin.
   */
  via: "owner" | "delegated";
}

export interface WorkspaceE1ControlPlaneDeps {
  custody: WorkspaceE1BrokerCustody;
  expectations: WorkspaceE1ExpectationStore;
  botKeyStore: { getActiveKeyForBotNpub?: (botNpub: string) => BotKeyRecord | null };
  keyVault: { withKey<T>(record: BotKeyRecord, operation: (secretKey: Uint8Array) => T | Promise<T>): Promise<T> };
  now?: () => number;
  /** Called when a workspace is (re)marked encrypted so native sessions bound to it are stopped. */
  onWorkspaceMarked?: (workspaceId: string) => void;
  /** First-pilot host gate: a refusal reason while native agent sessions run on this host (M4). */
  isolatedHostRefusal?: () => string | null;
  /** Out-of-band invite acceptance (trusted subscriptions, durable pins). Absent: accept-invite is unavailable. */
  invites?: Pick<E1InviteAcceptanceDeps, "pendingInvites" | "findTrustedSubscriptions" | "createClient">;
}

type ControlBody = Record<string, unknown>;

function str(body: ControlBody, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value.trim() : "";
}

function errorResponse(error: unknown): Response {
  if (error instanceof E1Error) {
    return Response.json({ error: error.message, code: error.code }, { status: error.httpStatus });
  }
  return Response.json({ error: error instanceof Error ? error.message : "workspace_e1_control_failed", code: "workspace_e1_control_failed" }, { status: 400 });
}

export class WorkspaceE1ControlPlane {
  constructor(private readonly deps: WorkspaceE1ControlPlaneDeps) {}

  /** Handles `/api/workspace-encryption/control/*` for an already-authenticated owner principal. */
  async handle(request: Request, url: URL, method: string, principal: WorkspaceE1ControlPrincipal | null): Promise<Response | null> {
    if (!url.pathname.startsWith(WORKSPACE_E1_CONTROL_PREFIX)) return null;
    if (!principal?.ownerNpub) return Response.json({ error: "Owner authentication required", code: "unauthorized" }, { status: 401 });
    if (method !== "POST") return Response.json({ error: "Not found" }, { status: 404 });
    const operation = url.pathname.slice(WORKSPACE_E1_CONTROL_PREFIX.length);
    const body = await request.json().catch(() => null) as ControlBody | null;
    if (!body || typeof body !== "object") return Response.json({ error: "JSON body required", code: "validation_error" }, { status: 400 });
    const custodyChanging = operation === "install-grant" || operation === "apply-policy" || operation === "restore" || operation === "accept-invite";
    const hostRefusal = custodyChanging ? this.deps.isolatedHostRefusal?.() ?? null : null;
    if (hostRefusal) return Response.json({ error: "E1 keys may only be installed on a restricted-executor host", code: hostRefusal }, { status: 409 });
    const bot = this.resolveOwnedBot(str(body, "botNpub"), principal.ownerNpub);
    if (bot instanceof Response) return bot;
    const workspaceId = str(body, "workspaceId");
    try {
      switch (operation) {
        case "accept-invite":
          return Response.json(await this.acceptInvite(bot, principal.ownerNpub, body));
        case "sign-recipient-proof":
          if (principal.via !== "owner") return ownerOnly();
          return Response.json(await this.signRecipientProof(bot, workspaceId, body));
        case "install-grant":
          if (principal.via !== "owner") return Response.json(await this.installGrantFromStoredPin(bot, workspaceId, body));
          return Response.json(await this.installGrant(bot, workspaceId, body));
        case "apply-policy":
          return Response.json(await this.applyPolicy(bot, workspaceId, body));
        case "restore":
          return Response.json(await this.restore(bot, workspaceId, body));
        case "lock":
          return Response.json(this.deps.custody.lock(bot.botPubkeyHex));
        default:
          return Response.json({ error: "Not found" }, { status: 404 });
      }
    } catch (error) {
      if (error instanceof E1InviteRefusal) return Response.json({ error: error.message, code: error.code }, { status: error.status });
      return errorResponse(error);
    }
  }

  async acceptInvite(bot: BotKeyRecord, ownerNpub: string, body: ControlBody) {
    if (!this.deps.invites) throw new E1InviteRefusal(409, "invite_acceptance_unavailable", "Invite acceptance is not configured");
    const result = await acceptE1Invite({
      custody: this.deps.custody,
      expectations: this.deps.expectations,
      keyVault: this.deps.keyVault,
      ...this.deps.invites,
    }, { owner: ownerNpub, bot, inviteToken: str(body, "inviteToken") });
    this.deps.onWorkspaceMarked?.(result.workspace_uuid);
    return result;
  }

  /** Delegated install: trust only from a stored, accepted, unconsumed invite pin; body trust is refused. */
  async installGrantFromStoredPin(bot: BotKeyRecord, workspaceId: string, body: ControlBody) {
    requireWorkspace(workspaceId);
    if (body.trust !== undefined || body.pinnedPolicyEventId !== undefined) {
      throw new E1InviteRefusal(409, "invite_pin_required", "Delegated installs use the stored invite pin; explicit trust is refused");
    }
    const pin = this.deps.invites?.pendingInvites.listActive(workspaceId, bot.botPubkeyHex, bot.userNpub).find((row) => row.state === "rp_accepted");
    if (!pin) throw new E1InviteRefusal(409, "invite_pin_required", "No accepted invite pin for this bot and workspace");
    const result = await this.deps.keyVault.withKey(bot, async (secretKey) => await this.deps.custody.installWorkspaceGrant({
      botPubkeyHex: bot.botPubkeyHex,
      botSecretKey: secretKey,
      grantEvent: body.grantEvent as Event,
      epochEvents: Array.isArray(body.epochEvents) ? body.epochEvents as Event[] : [],
      policyEvent: body.policyEvent as Event,
      trust: inviteTrustFromPin(pin),
      boundWorkspaceId: workspaceId,
    }));
    this.markExpectation(workspaceId, bot.botPubkeyHex, (body.policyEvent as Event | undefined)?.id ?? null);
    this.deps.invites!.pendingInvites.setState(workspaceId, bot.botPubkeyHex, pin.anchor_event_id, "installed");
    return result;
  }

  async signRecipientProof(bot: BotKeyRecord, workspaceId: string, body: ControlBody) {
    requireWorkspace(workspaceId);
    return await this.deps.keyVault.withKey(bot, async (secretKey) => await this.deps.custody.signRecipientProof({
      botPubkeyHex: bot.botPubkeyHex,
      botSecretKey: secretKey,
      anchorEvent: body.anchorEvent as Event,
      inviteSecretHex: str(body, "inviteSecretHex") || undefined,
      boundWorkspaceId: workspaceId,
      nowSeconds: this.nowSeconds(),
    }));
  }

  async installGrant(bot: BotKeyRecord, workspaceId: string, body: ControlBody) {
    requireWorkspace(workspaceId);
    const result = await this.deps.keyVault.withKey(bot, async (secretKey) => await this.deps.custody.installWorkspaceGrant({
      botPubkeyHex: bot.botPubkeyHex,
      botSecretKey: secretKey,
      grantEvent: body.grantEvent as Event,
      epochEvents: Array.isArray(body.epochEvents) ? body.epochEvents as Event[] : [],
      policyEvent: body.policyEvent as Event,
      trust: body.trust as E1GrantTrust | undefined,
      pinnedPolicyEventId: str(body, "pinnedPolicyEventId") || undefined,
      boundWorkspaceId: workspaceId,
    }));
    this.markExpectation(workspaceId, bot.botPubkeyHex, (body.policyEvent as Event | undefined)?.id ?? null);
    return result;
  }

  async applyPolicy(bot: BotKeyRecord, workspaceId: string, body: ControlBody) {
    requireWorkspace(workspaceId);
    const result = await this.deps.custody.applyPolicyUpdate({
      botPubkeyHex: bot.botPubkeyHex,
      workspaceUuid: workspaceId,
      policyEvent: body.policyEvent as Event,
      epochEvent: body.epochEvent as Event | undefined,
      intermediateEpochs: Array.isArray(body.intermediateEpochs) ? body.intermediateEpochs as never : undefined,
      boundWorkspaceId: workspaceId,
    });
    this.markExpectation(workspaceId, bot.botPubkeyHex, (body.policyEvent as Event | undefined)?.id ?? null);
    return result;
  }

  async restore(bot: BotKeyRecord, workspaceId: string, body: ControlBody) {
    requireWorkspace(workspaceId);
    const minimum = typeof body.minimumPolicyGeneration === "number" ? body.minimumPolicyGeneration : 0;
    const status = await this.deps.custody.restoreProtectedState({
      botPubkeyHex: bot.botPubkeyHex,
      workspaceUuid: workspaceId,
      // Floor is the locally verified pin; an owner may raise it, never lower it.
      minimumPolicyGeneration: Math.max(minimum, this.deps.expectations.verifiedFloor(workspaceId)) || undefined,
    });
    this.markExpectation(workspaceId, bot.botPubkeyHex, null);
    return status;
  }

  /**
   * Boot restore of every persisted custody blob, floored at the verified pin. Failures leave that
   * bot's custody wiped (fail closed); results carry opaque ids and codes only.
   */
  async restoreAllPersisted(): Promise<Array<{ workspaceUuid: string; botPubkeyHex: string; ok: boolean; code?: string }>> {
    const results: Array<{ workspaceUuid: string; botPubkeyHex: string; ok: boolean; code?: string }> = [];
    const hostRefusal = this.deps.isolatedHostRefusal?.() ?? null;
    if (hostRefusal) {
      return this.deps.custody.listProtectedState().map((entry) => ({ ...entry, ok: false, code: hostRefusal }));
    }
    for (const entry of this.deps.custody.listProtectedState()) {
      try {
        await this.deps.custody.restoreProtectedState({
          botPubkeyHex: entry.botPubkeyHex,
          workspaceUuid: entry.workspaceUuid,
          minimumPolicyGeneration: this.deps.expectations.verifiedFloor(entry.workspaceUuid) || undefined,
        });
        this.markExpectation(entry.workspaceUuid, entry.botPubkeyHex, null);
        results.push({ ...entry, ok: true });
      } catch (error) {
        results.push({ ...entry, ok: false, code: error instanceof E1Error ? error.code : "restore_failed" });
      }
    }
    return results;
  }

  private markExpectation(workspaceId: string, botPubkeyHex: string, policyEventId: string | null): void {
    const status = this.deps.custody.getStatus(botPubkeyHex, workspaceId);
    if (status.mode !== "encrypted_active" && status.mode !== "encrypted_paused") return;
    this.deps.expectations.markVerified({
      workspace_uuid: workspaceId,
      mode: status.mode,
      policy_generation: Number(status.policy_generation) || 0,
      policy_event_id: policyEventId,
      active_epoch: Number(status.active_epoch) || null,
    });
    this.deps.onWorkspaceMarked?.(workspaceId);
  }

  private resolveOwnedBot(botNpub: string, ownerNpub: string): BotKeyRecord | Response {
    if (!botNpub) return Response.json({ error: "botNpub is required", code: "validation_error" }, { status: 400 });
    const record = this.deps.botKeyStore.getActiveKeyForBotNpub?.(botNpub) ?? null;
    if (!record || record.userNpub !== ownerNpub) {
      return Response.json({ error: "Bot is not managed by this owner", code: "forbidden" }, { status: 403 });
    }
    return record;
  }

  private nowSeconds(): number {
    return Math.floor((this.deps.now?.() ?? Date.now()) / 1000);
  }
}

function ownerOnly(): Response {
  return Response.json({ error: "This operation requires the owner's own authentication", code: "owner_only" }, { status: 403 });
}

function requireWorkspace(workspaceId: string): void {
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, "workspaceId must be a UUID", 400);
  }
}
