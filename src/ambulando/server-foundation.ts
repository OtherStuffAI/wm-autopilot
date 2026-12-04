import { nip19 } from "nostr-tools";
import { sha256 } from "./message-source";
import type { AgentType } from "../agent-types";
import type { WorkspaceSubscriptionStore } from "../agent-chat/workspace-subscription-store";
import type { BackendConnectionStore } from "../agent-chat/backend-connection-store";
import type { AgentDefinitionStore } from "../agent-chat/agent-definition-store";
import type { ProcessManager } from "../agents/process-manager";
import type { CapabilityBroker } from "../signing/capability-broker";
import type { SessionDispatchService } from "../session-dispatch/session-dispatch-service";
import type { SessionDispatchStore } from "../session-dispatch/session-dispatch-store";
import type { PromptQueueStore } from "../storage/prompt-queue-store";
import { transportForConnection } from "../agent-chat/tower-transport-runtime";
import { AppConsumerConfigurationStore } from "./host-store";
import { AppConsumerPrincipals } from "./service-principals";
import { AppConsumerHost, authorizeConsumerConfiguration } from "./host";

export function createAppConsumerFoundation(input: {
  databasePath: string;
  subscriptions: WorkspaceSubscriptionStore;
  connections: BackendConnectionStore;
  profiles: AgentDefinitionStore;
  installation: () => { npub: string; endpoint: string } | null;
}) {
  const configurations = new AppConsumerConfigurationStore(input.databasePath);
  const scope = {
    subscriptions: input.subscriptions,
    profile: (id: string) => input.profiles.getByAgentId(id),
    connection: (owner: string, id: string) =>
      input.connections
        .listAvailableForManagerNpub(owner)
        .find((record) => record.backendConnectionId === id) ?? null,
    installation: input.installation,
  };
  const principals = new AppConsumerPrincipals(
    (id) => configurations.get(id),
    (value) => authorizeConsumerConfiguration(scope, value),
  );
  return {
    configurations,
    principals,
    attach(deps: {
      broker: CapabilityBroker;
      sessions: SessionDispatchService;
      dispatches: SessionDispatchStore;
      manager: ProcessManager;
      queue: PromptQueueStore;
      defaultAgent: AgentType;
      dataDirectory: string;
      signingApproved: (
        value: import("./host-store").AppConsumerConfiguration,
      ) => boolean;
      log: (id: string, error: string | null) => void;
    }) {
      return new AppConsumerHost({
        ...scope,
        targets: (owner) => ({
          installation: (() => {
            const value = input.installation();
            if (!value) return null;
            const decoded = nip19.decode(value.npub);
            if (decoded.type !== "npub") return null;
            return {
              ...value,
              installationId: `autopilot_${sha256(decoded.data).slice(0, 32)}`,
            };
          })(),
          connections: input.connections
            .listAvailableForManagerNpub(owner)
            .map((record) => ({
              connectionId: record.backendConnectionId,
              origin: record.backendBaseUrl,
              serviceNpub: record.serviceNpub,
            })),
          profiles: input.profiles
            .listForManagerNpub(owner)
            .filter((profile) => profile.enabled && !profile.archived)
            .map((profile) => ({
              profileId: profile.agentId,
              botNpub: profile.botNpub,
              label: profile.label,
              enabled: profile.enabled,
            })),
        }),
        configurations,
        principals,
        broker: deps.broker,
        sessions: deps.sessions,
        dispatches: deps.dispatches,
        defaultAgent: deps.defaultAgent,
        dataDirectory: deps.dataDirectory,
        signingApproved: deps.signingApproved,
        witness: async (record) => {
          const session = deps.manager.getSession(record.workerSessionId);
          if (
            !session ||
            session.status !== "running" ||
            session.metadata?.ambulandoIntentKey !==
              record.reportingContext.ambulandoIntentKey
          )
            return null;
          const queued = deps.queue
            .getSessionQueue(session.id)
            .some(
              (prompt) =>
                prompt.type === "session_dispatch" &&
                prompt.payload?.dispatchId === record.dispatchId,
            );
          return {
            sessionId: session.id,
            owned: true,
            state: queued
              ? "queued"
              : session.agentRuntimeStatus === "running"
                ? "working"
                : "waiting",
          };
        },
        transport: (connection) => {
          const transport = transportForConnection(connection);
          return (async (input, init) => {
            const target = transport.target(String(input));
            if (target.toString() !== String(input))
              throw new Error("Fresh app transport changed its signed target");
            return transport.fetch(
              input instanceof Request ? input.url : input,
              init,
            );
          }) as typeof fetch;
        },
        report: (subscriptionId, error) => {
          const record =
            input.subscriptions.getBySubscriptionId(subscriptionId);
          if (record) {
            const at = new Date().toISOString();
            input.subscriptions.save({
              ...record,
              sseStatus: error ? "disconnected" : "connected",
              healthStatus: error ? "degraded" : "healthy",
              lastEventPollOkAt: error ? record.lastEventPollOkAt : at,
              lastEventPollErrorAt: error ? at : null,
              lastEventPollErrorCode: error,
              lastErrorCode: error,
              lastErrorAt: error ? at : null,
            });
          }
          deps.log(subscriptionId, error);
        },
      });
    },
  };
}
