import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getPublicKey, generateSecretKey, nip19 } from "nostr-tools";
import type { AgentDefinitionRecord } from "../../agent-chat/types";
import type { SessionDispatchService } from "../../session-dispatch/session-dispatch-service";
import type { SessionDispatchStore } from "../../session-dispatch/session-dispatch-store";
import { typedInboxChannel, verifyTypedInboxGrants } from "./contract";
import { TypedInboxService } from "./service";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptQueueStore } from "../../storage/prompt-queue-store";
import { SessionDispatchService as RealSessionDispatchService } from "../../session-dispatch/session-dispatch-service";
import { SessionDispatchStore as RealSessionDispatchStore } from "../../session-dispatch/session-dispatch-store";
import { loadCanonicalProposalExample, loadProcessingInboxSkill } from "../personal-inbox";
import { newStore, TypedWorld, type Actor } from "./test-world";

interface DispatchRecord {
  dispatchId: string;
  workerSessionId: string;
  state: string;
  terminalStatus: string | null;
  terminalMessage: string | null;
  prompt: string;
  reportingContext: Record<string, unknown>;
}

function harness(
  world: TypedWorld,
  opts: {
    agent?: Actor;
    store?: ReturnType<typeof newStore>;
    subscriptionId?: string;
    candidates?: string[];
    discover?: boolean;
    extraSubscriptions?: Array<Record<string, unknown>>;
    instructors?: string[];
    subscriptionExtras?: Record<string, unknown>;
    sessions?: SessionDispatchService;
    dispatches?: SessionDispatchStore;
  } = {},
) {
  const agent = opts.agent ?? world.agent;
  const store = opts.store ?? newStore();
  const records: DispatchRecord[] = [];
  const sessions = opts.sessions ?? {
    createForApp: async (
      input: { prompt: string; reportingContext: Record<string, unknown> },
      authorize: () => Promise<unknown>,
    ) => {
      await authorize();
      const record: DispatchRecord = {
        dispatchId: randomUUID(),
        workerSessionId: randomUUID(),
        state: "running",
        terminalStatus: null,
        terminalMessage: null,
        prompt: input.prompt,
        reportingContext: input.reportingContext,
      };
      records.push(record);
      return record;
    },
  } as unknown as SessionDispatchService;
  const dispatches = opts.dispatches ?? ({ list: () => records } as unknown as SessionDispatchStore);
  const subscription = {
    subscriptionId: opts.subscriptionId ?? randomUUID(),
    backendConnectionId: world.connectionId,
    backendBaseUrl: world.origin,
    towerServiceNpub: world.serviceNpub,
    workspaceId: world.workspaceId,
    sourceAppNpub: world.appNpub,
    managedByNpub: world.owner.npub,
    ...(opts.subscriptionExtras ?? {}),
  };
  const profile = () =>
    ({
      agentId: "profile-1",
      botNpub: agent.npub,
      workingDirectory: "/tmp/inbox",
      enabled: true,
      archived: false,
      instructorNpubs: opts.instructors ?? [world.owner.npub],
      directChat: { sessionAgent: "claude", directory: "/tmp/inbox", enabled: true },
    }) as unknown as AgentDefinitionRecord;
  const logs: string[] = [];
  const build = () =>
    new TypedInboxService({
      store,
      sessions,
      dispatches,
      defaultAgent: "claude",
      subscription: (id) => (id === subscription.subscriptionId ? subscription : null),
      profile,
      withIdentity: (npub, fn) =>
        npub === agent.npub ? fn(world.agentIdentity(agent)) : Promise.resolve(null),
      candidateAgents: () => opts.candidates ?? [],
      subscriptions: () => (opts.discover ? [subscription, ...(opts.extraSubscriptions ?? [])] as unknown as (typeof subscription)[] : []),
      discoverIntervalMs: 0,
      tower: world.tower,
      appDataFetch: () => world.fetchFor(agent),
      log: (message) => logs.push(message),
    });
  const service = build();
  const offer = (message: ReturnType<TypedWorld["capture"]>["message"], channel: unknown = world.channel()) =>
    service.offer({
      subscription,
      identity: world.agentIdentity(agent),
      channelId: world.channelId,
      channel,
      message,
    });
  return { store, records, service, build, offer, logs, subscription };
}

function ready(world: TypedWorld) {
  world.bind();
  return harness(world);
}

describe("typed Inbox authority contract", () => {
  const owner = nip19.npubEncode(getPublicKey(generateSecretKey()));
  const agent = nip19.npubEncode(getPublicKey(generateSecretKey()));
  const grant = (npub: string, id: string, permissions: string[], type = "person") => ({
    principal_type: type,
    principal: { type, id, actor_id: id, npub },
    permissions,
  });
  const exact = () => [
    grant(owner, "a", ["channel.read", "channel.write", "channel.manage", "channel.grants.read", "channel.grants.manage"]),
    grant(agent, "b", ["channel.read", "comment.create", "channel.grants.read"]),
  ];

  test("recognizes only the owner's Inbox channel metadata", () => {
    const channel = {
      id: "c1",
      kind: "channel",
      metadata: { system_key: "ambulando.inbox", personal_inbox: { schema_version: 1, owner_npub: owner } },
    };
    expect(typedInboxChannel(channel)).toEqual({ channelId: "c1", ownerNpub: owner });
    expect(typedInboxChannel({ ...channel, metadata: { system_key: "other" } })).toBeNull();
    expect(typedInboxChannel({ ...channel, kind: "dm" })).toBeNull();
    expect(typedInboxChannel({ id: "c1", kind: "channel", metadata: null })).toBeNull();
    expect(
      typedInboxChannel({ ...channel, metadata: { system_key: "ambulando.inbox", personal_inbox: { schema_version: 2, owner_npub: owner } } }),
    ).toBeNull();
  });

  test("accepts exactly the reviewed owner and agent bundles and nothing else", () => {
    expect(verifyTypedInboxGrants({ grants: exact(), ownerNpub: owner, agentNpub: agent })).toEqual({
      ownerActorId: "a",
      agentActorId: "b",
    });
    const extraPrincipal = [...exact(), grant(owner.replace("npub1", "npub1x"), "c", ["channel.read"])];
    const extraPermission = exact();
    extraPermission[1]!.permissions.push("channel.write");
    const missingPermission = exact();
    missingPermission[0]!.permissions.pop();
    const withGroup = [...exact(), grant("npub1g", "g", ["channel.read"], "group")];
    for (const grants of [extraPrincipal, extraPermission, missingPermission, withGroup, exact().slice(0, 1), "nope"])
      expect(() => verifyTypedInboxGrants({ grants, ownerNpub: owner, agentNpub: agent })).toThrow("typed_inbox_grants_invalid");
  });
});

describe("typed Inbox intake", () => {
  test("owner capture is claimed, prepared by a supervised session and published as proposal and options", async () => {
    const world = new TypedWorld();
    const { offer, records, service } = ready(world);
    const { message, captureId } = world.capture();

    const result = await offer(message);
    expect(result).toMatchObject({ handled: true, outcome: "admitted" });
    // Offer drains: the claim is durable and a structured-proposal session exists.
    expect(records).toHaveLength(1);
    expect(records[0]!.reportingContext.completionMode).toBe("structured_inbox_proposal");
    expect(records[0]!.prompt).toContain("Draft the partner comparison");
    expect(world.rows("capture_preparations")[0]).toMatchObject({ status: "preparing", capture_item_id: captureId });

    records[0]!.state = "completed";
    records[0]!.terminalStatus = "completed";
    records[0]!.terminalMessage = world.proposalOutput(captureId, message.id);
    await service.tick();

    expect(world.rows("capture_preparations")[0]).toMatchObject({ status: "ready" });
    expect(world.rows("capture_proposals")).toHaveLength(1);
    expect(world.rows("proposal_options")).toHaveLength(3);
    expect(world.rows("capture_proposals")[0]!.created_by_actor_id).toBe(world.agent.actorId);
  });

  test("the supervised worker receives the bundled skill, canonical schema and structured completion mode, and the worker's final is never chat", async () => {
    const world = new TypedWorld();
    world.bind();
    const root = mkdtempSync(join(tmpdir(), "typed-inbox-delivery-"));
    const dispatchStore = new RealSessionDispatchStore(join(root, "dispatch.db"));
    const queue = new PromptQueueStore(join(root, "queue.db"));
    const created: Array<{ agent: string; metadata: Record<string, unknown> }> = [];
    const manager = {
      getSession: () => undefined,
      getAdapter: () => null,
      createSession: async (agent: string, _dir: string, _name: string, _origin: unknown, _file: unknown, owner: string, metadata: Record<string, unknown>) => {
        created.push({ agent, metadata });
        return { id: "worker-1", npub: owner, metadata: { ...metadata, ownerNpub: owner }, status: "running", agent, port: 3700 };
      },
    };
    const dispatched: string[] = [];
    const real = new RealSessionDispatchService(dispatchStore, manager as never, queue, (worker) => { dispatched.push(worker.id); });
    const { offer } = harness(world, { sessions: real, dispatches: dispatchStore });
    const { message, captureId } = world.capture();

    expect(await offer(message)).toMatchObject({ handled: true, outcome: "admitted" });

    const [prompt] = queue.getSessionQueue("worker-1");
    expect(dispatched).toEqual(["worker-1"]);
    expect(prompt!.type).toBe("session_dispatch");
    expect(prompt!.content).toContain("Completion mode: structured_inbox_proposal.");
    expect(prompt!.content).toContain("do NOT post raw JSON to chat");
    expect(prompt!.content).toContain(loadProcessingInboxSkill("processing-inbox.v1"));
    expect(prompt!.content).toContain(JSON.stringify(loadCanonicalProposalExample(), null, 2));
    expect(prompt!.content).toContain("=== AUTHORITATIVE OUTPUT SCHEMA");
    expect(prompt!.content).toContain(captureId);
    expect(prompt!.content).toContain("Draft the partner comparison");
    const [record] = dispatchStore.list();
    expect(record!.prompt).toBe(prompt!.content);
    expect(record!.reportingContext).toMatchObject({ completionMode: "structured_inbox_proposal", channelId: world.channelId });
    expect(prompt!.payload).toEqual({ dispatchId: record!.dispatchId });
    expect(created[0]!.metadata).toMatchObject({ role: "dispatched-worker", flightdeckChannelId: world.channelId, nextAction: "reflect" });
    // Nothing the intake does posts a chat message: only the three producer tables are ever written.
    expect(world.requests.some((r) => r.path.includes("message"))).toBe(false);
  });

  test("the agent never writes a human table and every request pins the reviewed profile", async () => {
    const world = new TypedWorld();
    const { offer, records, service } = ready(world);
    const { message, captureId } = world.capture();
    await offer(message);
    records[0]!.terminalStatus = "completed";
    records[0]!.terminalMessage = world.proposalOutput(captureId, message.id);
    await service.tick();

    const tables = new Set(
      world.requests.flatMap((r) => (r.body?.ops as Array<{ table: string }> | undefined) ?? []).map((op) => op.table),
    );
    expect([...tables].sort()).toEqual(["capture_preparations", "capture_proposals", "proposal_options"]);
    expect(world.requests.every((r) => r.manifestVersion === "3")).toBe(true);
    expect(world.requests.some((r) => r.path.includes("message"))).toBe(false);
  });

  test("an owner mention seen before the capture row exists is recovered on the next tick, not after five minutes", async () => {
    const world = new TypedWorld();
    world.bind();
    const h = harness(world);
    const { message, captureId } = world.capture("Draft the partner comparison for Rick", false);
    const first = await h.offer(message);
    expect(first.outcome).toBe("no_active_capture");
    // The verified Inbox channel is remembered even though nothing could be admitted yet.
    expect(h.store.typedTargets().length).toBe(1);
    expect(h.records.length).toBe(0);
    // The client writes the capture row a moment later; the very next tick (not the five-minute scan) picks it up.
    world.insertCaptureRow(captureId, message.id as string);
    await h.service.tick();
    expect(h.records.length).toBe(1);
    expect(world.writeRequests().every((r) => !/capture_items|capture_selections|capture_handoffs|inbox_bindings/.test(r.path))).toBe(true);
  });

  test("captures made before the agent was assigned or while Autopilot was away are found without any mention and admitted once", async () => {
    const world = new TypedWorld();
    // An unmentioned capture (no Chief of Staff was assigned) already sits in the owner's Inbox; no mention was ever served.
    const { message, captureId } = world.capture("Think about the partner brief", true, false);
    world.bind();   // the assignment happens later
    const h = harness(world, { candidates: [world.agent.npub], discover: true });
    expect(h.store.typedTargets().length).toBe(0);
    await h.service.tick();
    expect(h.store.typedTargets().length).toBe(1);
    expect(h.records.length).toBe(1);
    // The original signed source is read, never rewritten, and nothing but producer tables is written; no chat message is posted.
    expect(world.writeRequests().every((r) => /capture_preparations|capture_proposals|proposal_options|batch/.test(r.path))).toBe(true);
    expect(world.messages.length).toBe(1); expect(world.messages[0]!.body).toBe("Think about the partner brief"); expect(captureId).toBeTruthy(); expect(message.mentions).toEqual([]);
    // A second scan does not admit the same capture again.
    await h.service.tick();
    expect(h.records.length).toBe(1);
  });

  test("discovery saves only the Inbox channels this agent is assigned to and never ordinary channels", async () => {
    const world = new TypedWorld();
    world.capture();
    world.bind();
    world.agentPermissions = ["channel.read", "comment.create"];   // the old two-permission bundle cannot verify the channel
    const h = harness(world, { candidates: [world.agent.npub], discover: true });
    expect(await h.service.discover()).toBe(0);
    expect(h.store.typedTargets().length).toBe(0);
    expect(world.writeRequests().length).toBe(0);
  });

  test("discovery is bounded: one scan per workspace and agent, only for active, instructed subscriptions of the agent's own profile", async () => {
    const world = new TypedWorld();
    world.capture();
    world.bind();
        // Two subscriptions of the same workspace for the same agent cost one scan.
    const dup = harness(world, { candidates: [world.agent.npub], discover: true, extraSubscriptions: [{ subscriptionId: randomUUID() }] });
    await dup.service.discover();
    const single = world.scopeScans;
    expect(single).toBe(1);
    const w2 = new TypedWorld();
    w2.capture();
    w2.bind();
    const one = harness(w2, { candidates: [w2.agent.npub], discover: true });
    await one.service.discover();
    expect(w2.scopeScans).toBe(single);
    // Stale subscriptions, another agent's subscription and an agent the manager cannot instruct are never scanned.
    for (const opts of [
      { subscriptionExtras: { lifecycleStatus: "locally_disconnected" } },
      { subscriptionExtras: { wsKeyStatus: "failed" } },
      { subscriptionExtras: { agentProfileId: "someone-else" } },
      { subscriptionExtras: { agentProfileId: null } },
      { instructors: [] as string[] },
    ]) {
      const w = new TypedWorld();
      w.capture();
      w.bind();
      const h = harness(w, { candidates: [w.agent.npub], discover: true, ...opts });
      expect(await h.service.discover()).toBe(0);
      expect(w.scopeScans).toBe(0);
      expect(w.requests.length).toBe(0);
      expect(h.store.typedTargets().length).toBe(0);
    }
  });

  test("ordinary typed channels and non-owner authors are untouched", async () => {
    const world = new TypedWorld();
    const { offer } = ready(world);
    const { message } = world.capture();
    const ordinary = { ...world.channel(), metadata: {} };
    expect(await offer(message, ordinary)).toEqual({ handled: false, outcome: "not_inbox_channel" });
    const stranger = { ...message, created_by_actor_npub: nip19.npubEncode(getPublicKey(generateSecretKey())) };
    expect(await offer(stranger)).toEqual({ handled: false, outcome: "not_inbox_channel" });
    expect(world.requests).toHaveLength(0);
  });

  test("an unsigned capture in the owner's Inbox is refused without any write", async () => {
    const world = new TypedWorld();
    const { offer } = ready(world);
    const { message } = world.capture();
    const result = await offer({ ...message, metadata: {} });
    expect(result).toMatchObject({ handled: true, outcome: "refused", code: "message_source_invalid" });
    expect(world.writeRequests()).toHaveLength(0);
  });

  test("a channel with an extra principal or extra permission is refused and nothing is written", async () => {
    for (const mutate of [
      (w: TypedWorld) =>
        w.extraGrants.push({
          principal_type: "person",
          principal: { type: "person", id: "x", actor_id: "x", npub: w.owner.npub.replace("npub1", "npub1q") },
          permissions: ["channel.read"],
        }),
      (w: TypedWorld) => w.agentPermissions.push("channel.write"),
    ]) {
      const world = new TypedWorld();
      const { offer, records } = ready(world);
      const { message } = world.capture();
      mutate(world);
      const result = await offer(message);
      expect(result).toMatchObject({ handled: true, outcome: "refused", code: "typed_inbox_grants_invalid" });
      expect(records).toHaveLength(0);
      expect(world.writeRequests()).toHaveLength(0);
    }
  });

  test("grants the agent cannot read refuse as unverifiable and are never treated as an absent Inbox", async () => {
    const world = new TypedWorld();
    world.grantsReadable = false;
    const { offer, records } = ready(world);
    const { message } = world.capture();
    const result = await offer(message);
    expect(result).toMatchObject({ handled: true, outcome: "refused", code: "typed_inbox_grants_unverifiable" });
    expect(records).toHaveLength(0);
    expect(world.requests).toHaveLength(0);
  });

  test("an unapproved or absent typed profile is a no-op, but authorization failures are not swallowed", async () => {
    for (const installed of ["none", "v2"] as const) {
      const world = new TypedWorld();
      world.installed = installed;
      const { offer, records } = ready(world);
      const { message } = world.capture();
      const result = await offer(message);
      expect(result).toMatchObject({ handled: true, outcome: "not_installed" });
      expect(records).toHaveLength(0);
      expect(world.writeRequests()).toHaveLength(0);
    }
    const denied = new TypedWorld();
    denied.capabilitiesStatus = 403;
    const { offer } = ready(denied);
    const { message } = denied.capture();
    expect(await offer(message)).toMatchObject({ handled: true, outcome: "refused" });
    const wrongSha = new TypedWorld();
    wrongSha.installed = "v3-wrong-sha";
    const second = ready(wrongSha);
    expect(await second.offer(wrongSha.capture().message)).toMatchObject({
      handled: true,
      outcome: "refused",
      code: "typed_inbox_manifest_mismatch",
    });
  });

  test("invalid skill output fails the preparation with a code and publishes no proposal", async () => {
    const world = new TypedWorld();
    const { offer, records, service } = ready(world);
    const { message } = world.capture();
    await offer(message);
    records[0]!.terminalStatus = "completed";
    records[0]!.terminalMessage = "I saved the proposal for you!";
    await service.tick();
    expect(world.rows("capture_preparations")[0]).toMatchObject({ status: "failed", error_code: "invalid_structured_proposal" });
    expect(world.rows("capture_proposals")).toHaveLength(0);
  });

  test("a lost publish reply replays the same mutation without a duplicate proposal", async () => {
    const world = new TypedWorld();
    const { offer, records, service } = ready(world);
    const { message, captureId } = world.capture();
    await offer(message);
    records[0]!.terminalStatus = "completed";
    records[0]!.terminalMessage = world.proposalOutput(captureId, message.id);
    world.loseNextBatchReply = true;
    await service.tick();
    // The write committed but the reply was lost: the retained mutation is replayed on the next tick.
    expect(world.rows("capture_proposals")).toHaveLength(1);
    await service.tick();
    expect(world.rows("capture_proposals")).toHaveLength(1);
    expect(world.rows("capture_preparations")[0]).toMatchObject({ status: "ready" });
    const ids = world.requests.filter((r) => r.path === "/batch").map((r) => r.body!.client_mutation_id);
    expect(ids.filter((id) => id === ids[ids.length - 1]).length).toBeGreaterThanOrEqual(2);
  });

  test("a lost claim reply replays and still yields one preparation and one worker", async () => {
    const world = new TypedWorld();
    const { offer, records, service } = ready(world);
    const { message } = world.capture();
    world.loseNextBatchReply = true;
    expect(await offer(message)).toMatchObject({ outcome: "admitted" });
    expect(records).toHaveLength(0);
    await service.tick();
    expect(world.rows("capture_preparations")).toHaveLength(1);
    expect(records).toHaveLength(1);
    await service.tick();
    expect(records).toHaveLength(1);
  });

  test("a bumped capture generation fences the late result: no proposal is written for the old generation", async () => {
    const world = new TypedWorld();
    const { offer, records, service } = ready(world);
    const { message, captureId } = world.capture();
    await offer(message);
    const output = world.proposalOutput(captureId, message.id);
    const capture = world.tables.get("capture_items")!.get(captureId)!;
    capture.processing_generation = "2";
    capture.row_version = "2";
    records[0]!.terminalStatus = "completed";
    records[0]!.terminalMessage = output;
    await service.tick();
    expect(world.rows("capture_proposals")).toHaveLength(0);
    const generations = world.rows("capture_preparations").map((p) => [p.processing_generation, p.status]);
    // The stale attempt stays unpublished; only the new generation is claimed afresh by recovery.
    expect(generations).toContainEqual(["1", "preparing"]);
    expect(generations).toContainEqual(["2", "preparing"]);
  });

  test("a same-agent assignment revision bump fences the result of the earlier revision", async () => {
    const world = new TypedWorld();
    const { offer, records, service } = ready(world);
    const { message, captureId } = world.capture();
    await offer(message);
    records[0]!.terminalStatus = "completed";
    records[0]!.terminalMessage = world.proposalOutput(captureId, message.id);
    world.bind("2");
    await service.tick();
    expect(world.rows("capture_proposals")).toHaveLength(0);
    expect(world.rows("capture_preparations").map((p) => [p.assignment_revision, p.status])).toContainEqual(["2", "preparing"]);
  });

  test("a reassigned agent is fenced and writes nothing; the new agent runs only from its own claim", async () => {
    const world = new TypedWorld();
    const first = ready(world);
    const oldAgent = world.agent;
    const { message, captureId } = world.capture();
    await first.offer(message);
    const stale = world.proposalOutput(captureId, message.id);
    first.records[0]!.terminalStatus = "completed";
    first.records[0]!.terminalMessage = stale;

    // The owner reassigns the Inbox: a different agent, its own grants and a higher assignment revision.
    const sk = generateSecretKey();
    const replacement: Actor = { sk, npub: nip19.npubEncode(getPublicKey(sk)), actorId: randomUUID() };
    world.agent = replacement;
    world.bind("2", replacement);

    const before = world.requests.filter((r) => r.actor === oldAgent.npub && r.path === "/batch").length;
    await first.service.tick();
    expect(world.requests.filter((r) => r.actor === oldAgent.npub && r.path === "/batch")).toHaveLength(before);
    expect(world.rows("capture_proposals")).toHaveLength(0);

    const second = harness(world, {
      agent: replacement,
      store: first.store,
      subscriptionId: first.subscription.subscriptionId,
      candidates: [replacement.npub],
    });
    await second.service.tick();
    expect(second.records).toHaveLength(1);
    expect(world.rows("capture_preparations").find((p) => p.assigned_producer_actor_id === replacement.actorId)).toMatchObject({
      assignment_revision: "2",
      status: "preparing",
    });
    second.records[0]!.terminalStatus = "completed";
    second.records[0]!.terminalMessage = world.proposalOutput(captureId, message.id);
    await second.service.tick();
    expect(world.rows("capture_proposals")).toHaveLength(1);
    expect(world.rows("capture_proposals")[0]).toMatchObject({
      created_by_actor_id: replacement.actorId,
      assignment_revision: "2",
    });
  });

  test("restart recovery re-admits a failed attempt under a fresh recovery intent", async () => {
    const world = new TypedWorld();
    const first = ready(world);
    const { message, captureId } = world.capture();
    await first.offer(message);
    first.records[0]!.terminalStatus = "completed";
    first.records[0]!.terminalMessage = "not json";
    await first.service.tick();
    expect(world.rows("capture_preparations")[0]).toMatchObject({ status: "failed" });

    // A restarted host rebuilds its services from the durable registry alone.
    const restarted = first.build();
    await restarted.tick();
    expect(first.records).toHaveLength(2);
    expect(first.records[1]!.reportingContext.completionMode).toBe("structured_inbox_proposal");
    first.records[1]!.terminalStatus = "completed";
    first.records[1]!.terminalMessage = world.proposalOutput(captureId, message.id);
    await restarted.tick();
    expect(world.rows("capture_preparations")[0]).toMatchObject({ status: "ready" });
    expect(world.rows("capture_proposals")).toHaveLength(1);
  });
});
