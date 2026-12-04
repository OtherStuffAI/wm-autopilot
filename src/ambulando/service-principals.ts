import type { AgentType } from "../agent-types";
import type { SessionSnapshot } from "../agents/process-manager";
import type { AppConsumerConfiguration } from "./host-store";
import { APP_CONSUMER_ROLE } from "../signing/app-consumer-policy";
import { configurationKey } from "./host-store";

/** Broker-only live service contexts. Never registered as model sessions, prompt transcripts or dashboard activity. */
export class AppConsumerPrincipals {
  private readonly active = new Map<
    string,
    { configuration: AppConsumerConfiguration; snapshot: SessionSnapshot }
  >();
  constructor(
    private readonly current: (
      subscriptionId: string,
    ) => AppConsumerConfiguration | null,
    private readonly authorize: (
      configuration: AppConsumerConfiguration,
    ) => boolean,
  ) {}
  id(subscriptionId: string): string {
    return `app-consumer-${subscriptionId}`;
  }
  register(
    configuration: AppConsumerConfiguration,
    profileAgent: AgentType,
  ): string {
    const id = this.id(configuration.subscriptionId),
      now = new Date().toISOString();
    const snapshot: SessionSnapshot = {
      id,
      agent: profileAgent,
      port: 0,
      name: "App consumer service",
      status: "running",
      startedAt: now,
      npub: configuration.ownerNpub,
      command: [],
      workingDirectory: "",
      logs: [],
      metadata: {
        AGENT: false,
        billingMode: "subscription",
        role: APP_CONSUMER_ROLE,
        agentChatAgentId: configuration.profileId,
        agentChatBotNpub: configuration.binding.signerNpub,
        flightdeckAgentNpub: configuration.binding.signerNpub,
        flightdeckWorkspaceId: configuration.binding.workspaceId,
        flightdeckBackendConnectionId: configuration.binding.connectionId,
        flightdeckTowerServiceNpub: configuration.binding.serviceNpub,
        flightdeckChannelId: configuration.binding.channelId,
        ambulandoFreshBinding: { ...configuration.binding },
      },
    };
    this.active.set(id, { configuration, snapshot });
    return id;
  }
  get(id: string): SessionSnapshot | null {
    const entry = this.active.get(id);
    if (!entry) return null;
    const current = this.current(entry.configuration.subscriptionId);
    if (
      !current?.enabled ||
      configurationKey(current) !== configurationKey(entry.configuration) ||
      !this.authorize(current)
    )
      return null;
    return entry.snapshot;
  }
  unregister(subscriptionId: string): void {
    this.active.delete(this.id(subscriptionId));
  }
}
