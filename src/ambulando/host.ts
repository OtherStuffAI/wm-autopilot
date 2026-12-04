import { join } from "node:path";
import { nip19 } from "nostr-tools";
import { isAgentType, type AgentType } from "../agent-types";
import type { WorkspaceSubscriptionStore } from "../agent-chat/workspace-subscription-store";
import type {
  AgentDefinitionRecord,
  BackendConnectionRecord,
} from "../agent-chat/types";
import type { CapabilityBroker } from "../signing/capability-broker";
import type { SessionDispatchService } from "../session-dispatch/session-dispatch-service";
import type { SessionDispatchStore } from "../session-dispatch/session-dispatch-store";
import { AppDataError, bindingKey } from "../app-data/client";
import { AmbulandoRuntime } from "./composition";
import { AppConsumerPrincipals } from "./service-principals";
import { appConsumerSigner } from "./service-signer";
import {
  AppConsumerConfigurationStore,
  freshSubscriptionNamespace,
  isFreshAppSubscription,
  validateConfiguration,
  type AppConsumerConfiguration,
} from "./host-store";
import { sha256 } from "./message-source";
import type { AmbulandoRuntimeOptions } from "./composition";

export interface AppConsumerHostDependencies {
  configurations: AppConsumerConfigurationStore;
  subscriptions: WorkspaceSubscriptionStore;
  principals: AppConsumerPrincipals;
  broker: CapabilityBroker;
  profile: (id: string) => AgentDefinitionRecord | null;
  targets: (owner: string) => unknown;
  connection: (owner: string, id: string) => BackendConnectionRecord | null;
  installation: () => { npub: string; endpoint: string } | null;
  defaultAgent: AgentType;
  dataDirectory: string;
  sessions: SessionDispatchService;
  dispatches: SessionDispatchStore;
  witness: AmbulandoRuntimeOptions["witness"];
  transport: (connection: BackendConnectionRecord) => typeof fetch;
  signingApproved: (configuration: AppConsumerConfiguration) => boolean;
  report: (subscriptionId: string, error: string | null) => void;
}
import { authorizeConsumerConfiguration } from "./host-authority";
export { authorizeConsumerConfiguration } from "./host-authority";

/** Actual host watcher lifecycle: broker-only service principal, durable existing subscription, no model watcher. */
export class AppConsumerHost {
  private readonly active = new Map<
    string,
    {
      runtime: AmbulandoRuntime;
      revoke: () => void;
      timer: ReturnType<typeof setTimeout> | null;
      running: boolean;
      stopped: boolean;
      error: string | null;
    }
  >();
  constructor(private readonly deps: AppConsumerHostDependencies) {}
  has(subscriptionId: string): boolean {
    return this.deps.configurations.get(subscriptionId) !== null;
  }
  status(subscriptionId: string): {
    enabled: boolean;
    running: boolean;
    error: string | null;
    kind: "app-consumer-service";
  } {
    const configuration = this.deps.configurations.get(subscriptionId),
      active = this.active.get(subscriptionId);
    return {
      enabled: configuration?.enabled ?? false,
      running: Boolean(active && !active.stopped),
      error:
        active?.error ??
        this.deps.subscriptions.getBySubscriptionId(subscriptionId)
          ?.lastErrorCode ??
        null,
      kind: "app-consumer-service",
    };
  }
  configure(
    value: AppConsumerConfiguration,
    workspaceOwnerNpub: string,
    cas?: { expectedRevision: number; operationId: string; payload: string },
  ): void {
    if (
      cas &&
      this.deps.configurations.replay(
        value.subscriptionId,
        cas.operationId,
        cas.payload,
      )
    )
      return;
    if (
      cas &&
      this.deps.configurations.revision(value.subscriptionId) !==
        cas.expectedRevision
    )
      throw new AppDataError("consumer_revision_conflict");
    validateConfiguration(value);
    const profile = this.deps.profile(value.profileId),
      connection = this.deps.connection(
        value.ownerNpub,
        value.binding.connectionId,
      );
    if (
      !profile ||
      profile.managedByNpub !== value.ownerNpub ||
      !connection ||
      connection.serviceNpub !== value.binding.serviceNpub ||
      connection.backendBaseUrl !== value.binding.origin
    )
      throw new AppDataError("consumer_local_binding_invalid");
    const existing = this.deps.subscriptions.getBySubscriptionId(
      value.subscriptionId,
    );
    if (
      existing &&
      (!isFreshAppSubscription(existing) ||
        existing.managedByNpub !== value.ownerNpub)
    )
      throw new AppDataError("legacy_subscription_conversion_forbidden");
    if (
      existing &&
      (existing.sourceAppSchemaNamespace !==
        freshSubscriptionNamespace(value.binding.channelId!) ||
        existing.agentProfileId !== value.profileId ||
        existing.backendConnectionId !== value.binding.connectionId ||
        existing.workspaceId !== value.binding.workspaceId ||
        existing.sourceAppNpub !== value.binding.appNpub ||
        existing.botNpub !== value.binding.signerNpub)
    )
      throw new AppDataError("consumer_subscription_binding_changed");
    if (
      value.enabled &&
      (!profile.enabled ||
        profile.archived ||
        !profile.directChat?.enabled ||
        !profile.capabilities.includes("chat_intercept") ||
        !this.deps.signingApproved(value))
    )
      throw new AppDataError("consumer_approval_required");
    if (!existing) {
      const record = this.deps.subscriptions.createDefault({
        managedByNpub: value.ownerNpub,
        workspaceOwnerNpub,
        backendConnectionId: value.binding.connectionId,
        backendBaseUrl: value.binding.origin,
        towerServiceNpub: value.binding.serviceNpub,
        workspaceId: value.binding.workspaceId,
        botNpub: value.binding.signerNpub,
        sourceAppNpub: value.binding.appNpub,
        agentProfileId: value.profileId,
        sourceAppSchemaNamespace: freshSubscriptionNamespace(
          value.binding.channelId!,
        ),
      });
      this.deps.subscriptions.save({
        ...record,
        subscriptionId: value.subscriptionId,
        sseStatus: "disabled",
      });
    }
    if (cas)
      this.deps.configurations.saveCas(
        value,
        cas.expectedRevision,
        cas.operationId,
        cas.payload,
      );
    else this.deps.configurations.save(value);
    this.stop(value.subscriptionId);
    if (value.enabled) this.start(value.subscriptionId);
  }
  startup(): void {
    for (const configuration of this.deps.configurations.list())
      if (configuration.enabled) {
        try {
          this.start(configuration.subscriptionId);
        } catch (error) {
          this.deps.report(
            configuration.subscriptionId,
            error instanceof Error ? error.message : "consumer_start_failed",
          );
        }
      }
  }
  start(subscriptionId: string): void {
    if (this.active.has(subscriptionId)) return;
    const value = this.deps.configurations.get(subscriptionId);
    if (
      !value?.enabled ||
      !authorizeConsumerConfiguration(this.deps, value) ||
      !this.deps.signingApproved(value)
    )
      throw new AppDataError("consumer_approval_required");
    const connection = this.deps.connection(
      value.ownerNpub,
      value.binding.connectionId,
    )!;
    const principal = this.deps.principals.register(
      value,
      this.agentType(value.profileId),
    );
    let signer: ReturnType<typeof appConsumerSigner> | undefined;
    try {
      signer = appConsumerSigner(this.deps.broker, value, principal);
      const runtime = this.createRuntime(value, signer);
      this.active.set(subscriptionId, {
        runtime,
        revoke: signer.revoke,
        timer: null,
        running: false,
        stopped: false,
        error: null,
      });
      void this.poll(subscriptionId, value.pollIntervalMs);
    } catch (error) {
      signer?.revoke();
      this.deps.principals.unregister(subscriptionId);
      throw error;
    }
  }
  private agentType(profileId: string): AgentType {
    const value =
      this.deps.profile(profileId)?.directChat?.sessionAgent ??
      this.deps.defaultAgent;
    if (!isAgentType(value))
      throw new AppDataError("consumer_agent_type_invalid");
    return value;
  }
  private createRuntime(
    value: AppConsumerConfiguration,
    signer: AmbulandoRuntimeOptions["signer"],
  ): AmbulandoRuntime {
    const local = () => {
      const profile = this.deps.profile(value.profileId),
        installation = this.deps.installation();
      if (
        !profile ||
        !installation ||
        !authorizeConsumerConfiguration(this.deps, value)
      )
        throw new AppDataError("consumer_local_binding_changed");
      const decoded = nip19.decode(installation.npub);
      if (decoded.type !== "npub")
        throw new AppDataError("consumer_installation_invalid");
      return {
        installationId: `autopilot_${sha256(decoded.data).slice(0, 32)}`,
        serviceNpub: installation.npub,
        endpoint: installation.endpoint,
        agentNpub: profile.botNpub,
        profileId: profile.agentId,
        managerNpub: value.ownerNpub,
        enabled: profile.enabled,
        agentType: this.agentType(value.profileId),
        directory: profile.directChat?.directory ?? profile.workingDirectory,
        canInstruct: (npub: string) =>
          this.deps
            .profile(value.profileId)
            ?.instructorNpubs?.includes(npub) === true,
      };
    };
    return new AmbulandoRuntime({
      binding: value.binding,
      currentBinding: () => {
        const current = this.deps.configurations.get(value.subscriptionId);
        return current?.enabled &&
          authorizeConsumerConfiguration(this.deps, current) &&
          bindingKey(current.binding) === bindingKey(value.binding)
          ? current.binding
          : null;
      },
      signer,
      rosterId: value.rosterId,
      subscriptionId: value.subscriptionId,
      local,
      databasePath: join(this.deps.dataDirectory, "wingman.db"),
      sessions: this.deps.sessions,
      dispatches: this.deps.dispatches,
      witness: this.deps.witness,
      fetchImpl: this.deps.transport(
        this.deps.connection(value.ownerNpub, value.binding.connectionId)!,
      ),
    });
  }
  targets(owner: string): unknown {
    return this.deps.targets(owner);
  }
  configuration(subscriptionId: string): AppConsumerConfiguration | null {
    return this.deps.configurations.get(subscriptionId);
  }
  dispatchForSession(sessionId: string) {
    const records = this.deps.dispatches
      .list()
      .filter((record) => record.workerSessionId === sessionId);
    if (records.length !== 1)
      throw new AppDataError("consumer_dispatch_context_missing");
    return records[0]!;
  }
  toolRuntime(
    subscriptionId: string,
    signer: AmbulandoRuntimeOptions["signer"],
  ): AmbulandoRuntime {
    const value = this.deps.configurations.get(subscriptionId);
    if (
      !value?.enabled ||
      !this.active.has(subscriptionId) ||
      !authorizeConsumerConfiguration(this.deps, value)
    )
      throw new AppDataError("consumer_runtime_unavailable");
    return this.createRuntime(value, signer);
  }
  private async poll(subscriptionId: string, interval: number): Promise<void> {
    const active = this.active.get(subscriptionId);
    if (!active || active.stopped || active.running) return;
    active.running = true;
    try {
      await active.runtime.pollOnce();
      if (active.stopped) return;
      active.error = null;
      this.deps.report(subscriptionId, null);
    } catch (error) {
      if (active.stopped) return;
      active.error = error instanceof Error ? error.message : "consumer_failed";
      this.deps.report(subscriptionId, active.error);
      const status = (error as { status?: number }).status;
      if (
        status === 401 ||
        status === 403 ||
        (status === 404 &&
          error instanceof AppDataError &&
          error.code === "unavailable") ||
        (error instanceof AppDataError &&
          ["app_binding_changed", "consumer_local_binding_changed"].includes(
            error.code,
          ))
      ) {
        this.stop(subscriptionId);
        return;
      }
    } finally {
      active.running = false;
      if (active.stopped) active.runtime.close();
    }
    if (!active.stopped) {
      active.timer = setTimeout(
        () => void this.poll(subscriptionId, interval),
        interval,
      );
      active.timer.unref?.();
    }
  }
  stop(subscriptionId: string): void {
    const active = this.active.get(subscriptionId);
    if (active) {
      active.stopped = true;
      if (active.timer) clearTimeout(active.timer);
      active.revoke();
      if (!active.running) active.runtime.close();
      this.active.delete(subscriptionId);
    }
    this.deps.principals.unregister(subscriptionId);
  }
  shutdown(): void {
    for (const id of [...this.active.keys()]) this.stop(id);
  }
  runtime(subscriptionId: string): AmbulandoRuntime | null {
    return this.active.get(subscriptionId)?.runtime ?? null;
  }
}
