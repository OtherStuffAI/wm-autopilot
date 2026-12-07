import type { AgentType } from "../../agent-types";
import { isAgentType } from "../../agent-types";
import {
  AppDataClient,
  AppDataError,
  type AppRuntimeBinding,
} from "../../app-data/client";
import type { AgentDefinitionRecord } from "../../agent-chat/types";
import {
  fetchPgRequest,
  signFlightDeckPgBotRequest,
  type FlightDeckPgBotIdentity,
  type FlightDeckPgMessage,
} from "../../agent-chat/tower-client";
import type { SessionDispatchService } from "../../session-dispatch/session-dispatch-service";
import type { SessionDispatchStore } from "../../session-dispatch/session-dispatch-store";
import type { AmbulandoConsumerStore } from "../consumer-store";
import {
  TYPED_INBOX_MANIFEST_SHA256,
  TYPED_INBOX_MANIFEST_VERSION,
  typedInboxChannel,
} from "./contract";
import { TypedInboxData } from "./data";
import {
  createTypedInboxBackend,
  defaultTowerFunctions,
  type TypedInboxTowerFunctions,
} from "./backend";
import {
  TypedInboxIntake,
  type TypedInboxIntakeResult,
  type TypedInboxLocalProfile,
} from "./intake";
import { TypedInboxProducer } from "./producer";
import { typedMessageSource } from "./source";

/** The subscription facts the typed Inbox needs; the host's own record satisfies this structurally. */
export interface TypedInboxSubscription {
  subscriptionId: string;
  backendConnectionId?: string | null;
  backendBaseUrl: string;
  towerServiceNpub?: string | null;
  workspaceId?: string | null;
  sourceAppNpub: string;
  managedByNpub: string | null;
  /** The agent profile this subscription belongs to; discovery scans a subscription only for its own agent. */
  agentProfileId?: string | null;
  lifecycleStatus?: string;
  wsKeyStatus?: string;
}

export interface TypedInboxServiceDeps {
  store: AmbulandoConsumerStore;
  sessions: SessionDispatchService;
  dispatches: SessionDispatchStore;
  defaultAgent: AgentType;
  subscription: (subscriptionId: string) => TypedInboxSubscription | null;
  /** Current local profile for the agent npub (null when absent). */
  profile: (
    subscription: TypedInboxSubscription,
    agentNpub: string,
  ) => AgentDefinitionRecord | null;
  /** Runs `fn` with the agent's current signing identity, releasing any key material afterwards. */
  withIdentity: <T>(
    agentNpub: string,
    fn: (identity: FlightDeckPgBotIdentity) => Promise<T>,
  ) => Promise<T | null>;
  /** Every subscription whose workspace may hold a typed Inbox; the Inbox channels the assigned agent can see are discovered from it. */
  subscriptions?: () => TypedInboxSubscription[];
  /** Minimum time between channel discovery scans per workspace and agent (default 5 minutes). */
  discoverIntervalMs?: number;
  /** Enabled local agents that could be assigned this subscription's Inbox (the assigned one is found by grants). */
  candidateAgents?: (subscription: TypedInboxSubscription) => string[];
  /** Minimum time between capture recovery scans per served channel and agent (default 5 minutes). */
  recoverIntervalMs?: number;
  tower?: TypedInboxTowerFunctions;
  /** Transport for typed App Data requests; defaults to the subscription's Tower transport. */
  appDataFetch?: (context: {
    backendConnectionId: string | null;
    subscriptionId: string;
    botIdentity: FlightDeckPgBotIdentity;
  }) => typeof fetch;
  log?: (message: string) => void;
}

function errorCode(error: unknown): string {
  return error instanceof AppDataError ? error.code : "typed_inbox_failed";
}

/** Expected when a candidate agent is not the channel's assigned agent: it cannot see or is not granted the Inbox. */
function isNotAssigned(error: unknown): boolean {
  return (
    error instanceof AppDataError &&
    (error.status === 404 ||
      ["typed_inbox_grants_invalid", "typed_inbox_grants_unverifiable"].includes(error.code))
  );
}

function localProfile(
  subscription: TypedInboxSubscription,
  profile: AgentDefinitionRecord | null,
  defaultAgent: AgentType,
): TypedInboxLocalProfile | null {
  if (!profile || !subscription.managedByNpub) return null;
  const agentType = profile.directChat?.sessionAgent ?? defaultAgent;
  if (!isAgentType(agentType)) return null;
  return {
    profileId: profile.agentId,
    agentNpub: profile.botNpub,
    managerNpub: subscription.managedByNpub,
    enabled: profile.enabled && !profile.archived,
    agentType,
    directory: profile.directChat?.directory ?? profile.workingDirectory,
    canInstruct: (npub) => profile.instructorNpubs?.includes(npub) === true,
  };
}

/**
 * Host-owned typed Inbox runtime. The Flight Deck subscription runtime offers it owner mentions in typed channels
 * and it periodically recovers and drains durable work. Ordinary channels and the core Inbox are never touched.
 */
export class TypedInboxService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /** Listing every readable capture is a full table scan, so recovery runs at start and then at a slow cadence. */
  private readonly recoveredAt = new Map<string, number>();
  private readonly discoveredAt = new Map<string, number>();
  private readonly tower: TypedInboxTowerFunctions;
  /** Channels whose owner mention arrived before the capture row did: recovered on the next tick, not after five minutes. */
  private readonly awaitingCapture = new Map<string, number>();

  constructor(private readonly deps: TypedInboxServiceDeps) {
    this.tower = deps.tower ?? defaultTowerFunctions;
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private typedBinding(
    subscription: TypedInboxSubscription,
    agentNpub: string,
    channelId: string,
  ): AppRuntimeBinding {
    if (
      !subscription.backendConnectionId ||
      !subscription.towerServiceNpub ||
      !subscription.workspaceId
    )
      throw new AppDataError("typed_inbox_subscription_unbound");
    return {
      profile: "fresh_app",
      connectionId: subscription.backendConnectionId,
      channelId,
      origin: new URL(subscription.backendBaseUrl).origin,
      serviceNpub: subscription.towerServiceNpub,
      signerNpub: agentNpub,
      workspaceId: subscription.workspaceId,
      appNpub: subscription.sourceAppNpub,
      manifestVersion: TYPED_INBOX_MANIFEST_VERSION,
      manifestSha256: TYPED_INBOX_MANIFEST_SHA256,
    };
  }

  private build(
    subscription: TypedInboxSubscription,
    identity: FlightDeckPgBotIdentity,
    channelId: string,
  ) {
    const binding = this.typedBinding(subscription, identity.botNpub, channelId);
    const context = {
      backendConnectionId: subscription.backendConnectionId ?? null,
      subscriptionId: subscription.subscriptionId,
      botIdentity: identity,
    };
    const client = new AppDataClient(
      binding,
      {
        botNpub: identity.botNpub,
        signNip98: ({ url, method, body }) =>
          signFlightDeckPgBotRequest({ ...context, url, method, body }),
      },
      () => {
        const current = this.deps.subscription(subscription.subscriptionId);
        return current &&
          current.workspaceId === binding.workspaceId &&
          current.sourceAppNpub === binding.appNpub &&
          current.backendConnectionId === binding.connectionId
          ? binding
          : null;
      },
      this.deps.appDataFetch?.(context) ??
        (((url: string | URL | Request, init?: RequestInit) =>
          fetchPgRequest(context, url as string | URL, init ?? {})) as typeof fetch),
    );
    const backend = createTypedInboxBackend(
      {
        ...context,
        backendBaseUrl: subscription.backendBaseUrl,
        workspaceId: binding.workspaceId,
        appNpub: binding.appNpub,
      },
      this.tower,
    );
    const data = new TypedInboxData(client, this.deps.store);
    const producer = new TypedInboxProducer(data, backend);
    const intake = new TypedInboxIntake({
      producer,
      data,
      store: this.deps.store,
      sessions: this.deps.sessions,
      dispatches: this.deps.dispatches,
      subscriptionId: subscription.subscriptionId,
      local: () =>
        localProfile(
          subscription,
          this.deps.profile(subscription, identity.botNpub),
          this.deps.defaultAgent,
        ),
      verifySource: (ref) =>
        backend.source(ref, identity.botNpub, ref.intake !== "inbox_assignment"),
    });
    return { intake, backend };
  }

  /**
   * Offers one mention of `agentNpub` in a typed channel. `handled:false` means the channel is not an Inbox
   * and ordinary chat must proceed untouched; otherwise the caller must not run the ordinary chat reply.
   */
  async offer(input: {
    subscription: TypedInboxSubscription;
    identity: FlightDeckPgBotIdentity;
    channelId: string;
    /** The channel as already hydrated by the caller; decides routing with no further request. */
    channel: unknown;
    message: FlightDeckPgMessage;
  }): Promise<TypedInboxIntakeResult> {
    const { subscription, identity, channelId } = input;
    const inbox = typedInboxChannel(input.channel);
    const author =
      input.message.created_by_actor_npub ?? input.message.sender_npub ?? null;
    if (!inbox || inbox.channelId !== channelId || inbox.ownerNpub !== author)
      return { handled: false, outcome: "not_inbox_channel" };
    try {
      const { intake } = this.build(subscription, identity, channelId);
      const source = typedMessageSource({
        message: input.message,
        workspaceId: subscription.workspaceId ?? "",
        channelId,
        agentNpub: identity.botNpub,
        requireMention: true,
      });
      const result = await intake.offer(source);
      if (result.outcome === "no_active_capture")
        this.awaitingCapture.set(`${subscription.subscriptionId}:${identity.botNpub}:${channelId}`, Date.now() + 10 * 60_000);
      if (result.outcome === "admitted")
        // Admission is durable; a transient drain failure is retried by the next tick, not reported as a refusal.
        await intake.drain().catch((error) => this.deps.log?.(`typed-inbox drain deferred: ${errorCode(error)}`));
      return result;
    } catch (error) {
      const code = errorCode(error);
      this.deps.log?.(`typed-inbox offer failed: ${code}`);
      return { handled: true, outcome: "refused", code };
    }
  }

  /**
   * Finds the Inbox channels the agent is assigned to without waiting for a mention. A capture sent before the agent was
   * assigned, or while Autopilot was away, has no mention to serve, so its channel would otherwise never become a recovery
   * target. Only channels whose exact grants assign this agent are saved; nothing is written to Tower.
   */
  async discover(nowMs = Date.now()): Promise<number> {
    let saved = 0;
    for (const subscription of this.deps.subscriptions?.() ?? []) {
      if (!subscription.workspaceId || !subscription.towerServiceNpub || !subscription.backendConnectionId || !subscription.managedByNpub) continue;
      // A stale or disconnected subscription cannot authenticate; scanning it only spends requests.
      if (subscription.lifecycleStatus !== undefined && subscription.lifecycleStatus !== "active") continue;
      if (subscription.wsKeyStatus !== undefined && subscription.wsKeyStatus !== "active") continue;
      for (const agentNpub of new Set(this.deps.candidateAgents?.(subscription) ?? [])) {
        // Only the subscription's own agent, only while that agent is enabled and instructed by the workspace manager,
        // and one scan per workspace and agent however many subscriptions point at it.
        const profile = this.deps.profile(subscription, agentNpub);
        if (!profile || !profile.enabled || profile.archived || !profile.instructorNpubs?.includes(subscription.managedByNpub)) continue;
        if (subscription.agentProfileId !== undefined && subscription.agentProfileId !== profile.agentId) continue;
        const key = `${subscription.towerServiceNpub}:${subscription.workspaceId}:${agentNpub}`;
        if (nowMs - (this.discoveredAt.get(key) ?? 0) < (this.deps.discoverIntervalMs ?? 300_000)) continue;
        this.discoveredAt.set(key, nowMs);
        try {
          await this.deps.withIdentity(agentNpub, async (identity) => {
            const backend = createTypedInboxBackend(
              {
                backendConnectionId: subscription.backendConnectionId ?? null,
                subscriptionId: subscription.subscriptionId,
                backendBaseUrl: subscription.backendBaseUrl,
                workspaceId: subscription.workspaceId as string,
                appNpub: subscription.sourceAppNpub,
                botIdentity: identity,
              },
              this.tower,
            );
            for (const inbox of await backend.inboxChannels()) {
              if (inbox.ownerNpub !== subscription.managedByNpub) continue;
              const { intake } = this.build(subscription, identity, inbox.channelId);
              if (!(await intake.serves(inbox.channelId))) continue;
              this.deps.store.saveTypedTarget(this.typedBinding(subscription, agentNpub, inbox.channelId), subscription.subscriptionId);
              saved++;
            }
          });
        } catch (error) {
          this.deps.log?.(`typed-inbox discovery failed: ${errorCode(error)}`);
        }
      }
    }
    return saved;
  }

  /**
   * Restart/reconnect recovery and drain for every typed Inbox this install has served. Each served channel is
   * offered to every candidate local agent; only the agent that the live grants and binding assign can act.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.discover();
      for (const target of this.deps.store.typedTargets()) {
        const subscription = this.deps.subscription(target.subscriptionId);
        const channelId = target.binding.channelId;
        if (!subscription || !channelId) continue;
        const agents = new Set([
          target.binding.signerNpub,
          ...(this.deps.candidateAgents?.(subscription) ?? []),
        ]);
        for (const agentNpub of agents) {
          try {
            await this.deps.withIdentity(agentNpub, async (identity) => {
              const { intake } = this.build(subscription, identity, channelId);
              // A reassigned or removed agent cannot recover new work, but must still fence its admitted work.
              const key = `${subscription.subscriptionId}:${agentNpub}:${channelId}`;
              const awaiting = (this.awaitingCapture.get(key) ?? 0) > Date.now();
              if (!awaiting) this.awaitingCapture.delete(key);
              const due =
                awaiting ||
                Date.now() - (this.recoveredAt.get(key) ?? 0) >=
                  (this.deps.recoverIntervalMs ?? 300_000);
              if (due) {
                await intake.recover(channelId).catch((error) => {
                  if (!isNotAssigned(error)) throw error;
                });
                this.recoveredAt.set(key, Date.now());
              }
              await intake.drain();
            });
          } catch (error) {
            if (!isNotAssigned(error))
              this.deps.log?.(`typed-inbox tick failed: ${errorCode(error)}`);
          }
        }
      }
    } finally {
      this.ticking = false;
    }
  }
}
