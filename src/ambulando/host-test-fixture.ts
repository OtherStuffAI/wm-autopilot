import type { coreTestFixture } from "./core-test-fixture";

/** Production host/stores/broker; synthetic key vault, process/model boundary and loopback transport only. */
export async function hostTestFixture(
  f: Awaited<ReturnType<typeof coreTestFixture>>,
) {
  const { finalizeEvent, generateSecretKey, getPublicKey, nip19 } =
    await import("nostr-tools");
  const { sha256 } = await import("./message-source");
  const { rowOperation } = await import("./writer");
  const { join } = await import("node:path");
  const { SessionDispatchService } = await import(
    "../session-dispatch/session-dispatch-service"
  );
  const { SessionDispatchStore } = await import(
    "../session-dispatch/session-dispatch-store"
  );
  const { PromptQueueStore } = await import("../storage/prompt-queue-store");
  const runtimeServicePubkey = getPublicKey(generateSecretKey()),
    runtimeServiceNpub = nip19.npubEncode(runtimeServicePubkey);
  const installationId = `autopilot_${sha256(runtimeServicePubkey).slice(0, 32)}`;
  const endpoint = "https://synthetic-autopilot.example";
  const directory = await f.bot.authority(),
    actor = directory.find((member) => member.npub === f.botNpub)!;
  const producerId = crypto.randomUUID(),
    connectionId = crypto.randomUUID(),
    rosterId = crypto.randomUUID();
  await f.writer.transaction("runtime-producer", {}, async () => [
    {
      kind: "resource_create",
      resource_id: producerId,
      parent_resource_id: f.channelId,
      inherit_permissions: ["read"],
    },
  ]);
  const producer = (await f.owner.request("GET", "/resources/graph"))
    .resources as any[];
  await f.writer.transaction("runtime-grants", {}, async () => [
    {
      kind: "resource_grants",
      resource_id: producerId,
      expected_revision: producer.find((row) => row.id === producerId).revision,
      grants: [
        {
          principal_type: "actor",
          principal_id: actor.actor_id,
          read: true,
          write: true,
          manage: true,
        },
      ],
    },
  ]);
  await f.writer.transaction("runtime-enroll", {}, async () => [
    rowOperation(
      "autopilot_connections",
      connectionId,
      {
        name: "Synthetic actual runtime",
        endpoint_url: endpoint,
        service_npub: runtimeServiceNpub,
        enabled: true,
        metadata_json: "{}",
      },
      f.channelId,
    ),
    rowOperation(
      "workspace_agents",
      rosterId,
      {
        connection_id: connectionId,
        agent_npub: f.botNpub,
        display_name: "Bot",
        sort_order: 0,
        is_visible: true,
        runtime_installation_id: installationId,
        runtime_actor_npub: f.botNpub,
        runtime_service_npub: runtimeServiceNpub,
        runtime_endpoint_url: endpoint,
        producer_resource_id: producerId,
        binding_revision: "1",
        metadata_json: "{}",
      },
      f.channelId,
    ),
  ]);
  const dispatches = new SessionDispatchStore(
    join(f.root, "actual-dispatch.sqlite"),
  );
  const queue = new PromptQueueStore(join(f.root, "actual-queue.sqlite"));
  const sessions = new Map<string, any>();
  let executions = 0;
  // The actual durable dispatcher/queue is used. Only process creation/model execution is simulated.
  const manager: any = {
    getSession: (id: string) => sessions.get(id),
    getAdapter: () => null,
    createSession: async (...args: any[]) => {
      executions++;
      const session = {
        id: crypto.randomUUID(),
        npub: args[5],
        metadata: args[6],
        status: "running",
        agentRuntimeStatus: "running",
      };
      sessions.set(session.id, session);
      return session;
    },
  };
  const service = new SessionDispatchService(
    dispatches,
    manager,
    queue,
    async () => {},
  );
  const actualCreate = service.createForApp.bind(service);
  let loseSubmissionResponse = true;
  service.createForApp = async (...args) => {
    const record = await actualCreate(...args);
    if (loseSubmissionResponse) {
      loseSubmissionResponse = false;
      throw new Error(
        "Synthetic lost submission response after durable dispatch",
      );
    }
    return record;
  };
  const { BackendConnectionStore } = await import(
    "../agent-chat/backend-connection-store"
  );
  const { AgentDefinitionStore } = await import(
    "../agent-chat/agent-definition-store"
  );
  const { WorkspaceSubscriptionStore } = await import(
    "../agent-chat/workspace-subscription-store"
  );
  const { createAppConsumerFoundation } = await import("./server-foundation");
  const { CapabilityBroker } = await import("../signing/capability-broker");
  const connections = new BackendConnectionStore(
      join(f.root, "actual-connections.sqlite"),
    ),
    profiles = new AgentDefinitionStore(join(f.root, "actual-profiles.sqlite")),
    subscriptions = new WorkspaceSubscriptionStore(
      join(f.root, "actual-subscriptions.sqlite"),
    );
  const connection = connections.createDefault({
    managedByNpub: f.ownerNpub,
    backendBaseUrl: f.binding.origin,
    serviceNpub: f.binding.serviceNpub,
  });
  connections.save(connection);
  profiles.save({
    agentId: "synthetic-profile",
    label: "Synthetic",
    botNpub: f.botNpub,
    workspaceOwnerNpub: f.ownerNpub,
    managedByNpub: f.ownerNpub,
    groupNpubs: [],
    workingDirectory: f.root,
    capabilities: ["chat_intercept"],
    enabled: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    instructorNpubs: [f.ownerNpub],
    directChat: {
      enabled: true,
      sessionAgent: "codex",
      directory: f.root,
      model: null,
      idleRetentionMinutes: 60,
    },
  });
  const foundation = createAppConsumerFoundation({
    databasePath: join(f.root, "actual-host.sqlite"),
    subscriptions,
    connections,
    profiles,
    installation: () => ({ npub: runtimeServiceNpub, endpoint }),
  });
  const keyRecord: any = {
    id: crypto.randomUUID(),
    userNpub: f.ownerNpub,
    botNpub: f.botNpub,
    botPubkeyHex: getPublicKey(f.botKey),
    isActive: 1,
  };
  const broker = new CapabilityBroker({
    getSession: (id) => sessions.get(id) ?? foundation.principals.get(id),
    authorizeAppDataBinding: () => true,
    botKeyStore: {
      getActiveKeyForUser: () => keyRecord,
      getActiveKeyForBotNpub: () => keyRecord,
    },
    keyVault: {
      withKey: async (_record, operation) =>
        operation(new Uint8Array(f.botKey)),
    },
  });
  const pollWaiters: Array<(error: string | null) => void> = [];
  const waitForPoll = () =>
    new Promise<string | null>((resolve) => pollWaiters.push(resolve));
  let pollDone!: (error: string | null) => void;
  const firstPoll = new Promise<string | null>((resolve) => {
    pollDone = resolve;
  });
  const host = foundation.attach({
    broker,
    sessions: service,
    dispatches,
    manager,
    queue,
    defaultAgent: "codex",
    dataDirectory: f.root,
    signingApproved: () => true,
    log: (_id, error) => {
      pollDone(error);
      pollWaiters.shift()?.(error);
    },
  });
  // Loopback transport only: production signing URL stays byte-exact; no model or active host service is used.
  (host as any).deps.transport = () => f.fetchImpl;
  const subscriptionId = crypto.randomUUID(),
    binding = {
      ...f.bot.binding,
      connectionId: connection.backendConnectionId,
      channelId: f.channelId,
    };
  const configuration = {
    subscriptionId,
    ownerNpub: f.ownerNpub,
    profileId: "synthetic-profile",
    rosterId,
    binding,
    enabled: true,
    pollIntervalMs: 300000,
    callsPerMinute: 600,
  };
  await f.writer.message({
    key: "composed-source",
    channelId: f.channelId,
    body: `@[Bot](mention:agent:${f.botNpub}) Create and inspect a synthetic task`,
    mentions: [{ type: "agent", npub: f.botNpub, label: "Bot" }],
    authorize: async () => {},
  });
  host.configure(configuration, f.ownerNpub);
  const runtime = host.runtime(subscriptionId)!;

  return {
    host,
    runtime,
    firstPoll,
    binding,
    subscriptionId,
    connectionId,
    rosterId,
    producerId,
    foundation,
    broker,
    dispatches,
    queue,
    sessions,
    actor,
    executions: () => executions,
    waitForPoll,
  };
}
