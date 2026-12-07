import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip19,
  type EventTemplate,
} from "nostr-tools";
import {
  AppDataClient,
  type AppRuntimeBinding,
  type JsonRecord,
} from "../app-data/client";
import { AmbulandoRuntime } from "./composition";
import { coreTestFixture } from "./core-test-fixture";
import { AmbulandoMessageConsumer } from "./message-consumer";
import { sha256 } from "./message-source";
import {
  AmbulandoPersonalInboxProducer,
  verifyProposalAuthorAndAssignment,
} from "./personal-inbox";
import {
  AmbulandoRuntimeAuthority,
  type LocalRuntimeAuthority,
} from "./runtime-authority";
import { AmbulandoSessionDispatch } from "./session-dispatch";
import { AmbulandoWriter, rowOperation } from "./writer";

const enabled =
  process.env.WINGMAN_ISOLATED_RUNTIME_TESTS === "1" &&
  Boolean(
    process.env.AMBULANDO_CORE_FIXTURE_SCRIPT &&
      process.env.AMBULANDO_CORE_SCHEMA_PATH,
  );
const contract = JSON.parse(
  readFileSync(
    join(import.meta.dir, "fixtures/personal-inbox-contract-v1.json"),
    "utf8",
  ),
);
type Fixture = Awaited<ReturnType<typeof coreTestFixture>>;

/**
 * Real core/Postgres, real runtime authority, generic intake and production dispatch adapter.
 * Only the model session is simulated. Setup rows mirror the app's owner-approved writes
 * (FreshCoreAgentEnrollment.approve and the Personal Inbox CoS assignment); all actors are disposable.
 */
async function harness(f: Fixture) {
  const npub = (key: Uint8Array) => nip19.npubEncode(getPublicKey(key));
  const signer = (key: Uint8Array) => ({
    botNpub: npub(key),
    signNip98: async (input: { url: string; method: string; body?: unknown }) => {
      const tags = [["u", input.url], ["method", input.method]];
      if (input.body !== undefined)
        tags.push(["payload", createHash("sha256").update(String(input.body)).digest("hex")]);
      const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, key);
      return "Nostr " + Buffer.from(JSON.stringify(event)).toString("base64");
    },
    signNostrEvent: async (template: EventTemplate) => finalizeEvent(template, key) as unknown as Record<string, unknown>,
  });
  const bound = (key: Uint8Array, channelId?: string): AppRuntimeBinding =>
    ({ ...f.binding, signerNpub: npub(key), ...(channelId ? { channelId } : {}) });
  const agentClient = (key: Uint8Array, channelId?: string) => {
    const binding = bound(key, channelId);
    return new AppDataClient(binding, signer(key), () => binding, f.fetchImpl);
  };
  const directory = await f.owner.authority();
  const actor = (value: string) => String(directory.find((m) => m.npub === value)!.actor_id);
  const ownerActor = actor(f.ownerNpub);

  // The actual local Autopilot installation the owner approves; each agent is one of its profiles.
  const runtimeKey = generateSecretKey();
  const runtimeServiceNpub = npub(runtimeKey);
  const endpoint = "https://autopilot.example";
  const installationId = `autopilot_${sha256(getPublicKey(runtimeKey)).slice(0, 32)}`;
  const local = (agentNpub: string): LocalRuntimeAuthority => ({
    installationId, serviceNpub: runtimeServiceNpub, endpoint, agentNpub, profileId: `inbox-${agentNpub.slice(5, 13)}`,
    managerNpub: f.ownerNpub, enabled: true, canInstruct: (author) => author === f.ownerNpub,
  });

  async function resource(id: string) {
    const graph = await f.owner.request("GET", "/resources/graph");
    return (graph.resources as JsonRecord[]).find((row) => row.id === id)!;
  }
  /** Owner-approved channel enrollment: the exact rows FreshCoreAgentEnrollment.approve writes. */
  async function enroll(channelId: string, agentNpub: string, key: string) {
    const agentActor = actor(agentNpub);
    const channel = await resource(channelId);
    const current = (await f.owner.request("GET", `/resources/${channelId}/grants`)).grants as JsonRecord[];
    const grants = current
      .filter((g) => !(g.principal_type === "actor" && g.principal_id === agentActor))
      .map((g) => ({ principal_type: g.principal_type, principal_id: g.principal_id, read: g.read, write: g.write, manage: g.manage }))
      .concat([{ principal_type: "actor", principal_id: agentActor, read: true, write: true, manage: false }]);
    const connectionId = randomUUID(), rosterId = randomUUID(), producerId = randomUUID();
    await f.writer.transaction(`enroll:${key}`, { channelId, agentNpub }, async () => [
      { kind: "resource_grants", resource_id: channelId, expected_revision: channel.revision, grants },
      { kind: "resource_create", resource_id: producerId, parent_resource_id: channelId, inherit_permissions: ["read"] },
      { kind: "resource_grants", resource_id: producerId, expected_revision: "1",
        grants: [{ principal_type: "actor", principal_id: agentActor, read: true, write: true, manage: true }] },
      rowOperation("autopilot_connections", connectionId, { name: "Autopilot", endpoint_url: endpoint, service_npub: runtimeServiceNpub,
        fips_transport_npub: null, enabled: true, archived_at: null, metadata_json: "{}" }, channelId),
      rowOperation("workspace_agents", rosterId, { connection_id: connectionId, agent_npub: agentNpub, display_name: "Chief of Staff",
        avatar_url: null, sort_order: 0, is_visible: true, archived_at: null, runtime_installation_id: installationId,
        runtime_actor_npub: agentNpub, runtime_service_npub: runtimeServiceNpub, runtime_endpoint_url: endpoint,
        producer_resource_id: producerId, binding_revision: "1", metadata_json: "{}" }, channelId),
    ]);
    return { rosterId, producerId };
  }

  /** The Personal Inbox exactly as the app provisions it: private system channel and binding. */
  async function inbox(assignedNpub: string | null) {
    const scopeId = randomUUID(), channelId = randomUUID(), bindingId = randomUUID();
    await f.writer.transaction(`inbox-scope:${scopeId}`, {}, async () => [
      { kind: "resource_create", resource_id: scopeId, parent_resource_id: null, inherit_permissions: [] },
      rowOperation("scopes", scopeId, { name: "Inbox", kind: "custom",
        metadata_json: JSON.stringify({ system_key: "ambulando.inbox.scope", personal_inbox: { schema_version: 1, kind: "scope" } }) }, scopeId),
    ]);
    const assigned = assignedNpub ? actor(assignedNpub) : null;
    await f.writer.transaction(`inbox-channel:${channelId}`, {}, async () => [
      { kind: "resource_create", resource_id: channelId, parent_resource_id: scopeId, inherit_permissions: [] },
      rowOperation("channels", channelId, { name: f.ownerNpub, kind: "system", description: "Personal Inbox",
        metadata_json: JSON.stringify({ system_key: "ambulando.inbox.channel",
          personal_inbox: { schema_version: 1, kind: "channel", owner_npub: f.ownerNpub, inbox_scope_id: scopeId } }) }, channelId),
      ...(assigned ? [{ kind: "resource_grants", resource_id: channelId, expected_revision: "1",
        grants: [{ principal_type: "actor", principal_id: assigned, read: true, write: true, manage: false }] }] : []),
      rowOperation("inbox_bindings", bindingId, { owner_actor_id: ownerActor, owner_npub: f.ownerNpub, inbox_scope_id: scopeId,
        assigned_cos_actor_id: assigned, assigned_cos_npub: assignedNpub, assigned_cos_display_name: assignedNpub ? "Chief of Staff" : null,
        assignment_revision: assigned ? "1" : "0", runtime_kind: assigned ? "autopilot" : null, contract_version: 1,
        skill_version: "processing-inbox.v1", provisioning_state: assigned ? "active" : "unassigned" }, channelId),
    ]);
    return { scopeId, channelId, bindingId };
  }

  /** FreshCorePersonalInboxEngine.reassignChiefOfStaff: replace the channel grant and fence by revision. */
  async function reassign(channelId: string, bindingId: string, agentNpub: string) {
    const binding = await f.owner.row("inbox_bindings", bindingId);
    const channel = await resource(channelId);
    const next = String(BigInt(String(binding.assignment_revision)) + 1n);
    await f.writer.transaction(`inbox-reassign:${bindingId}:${next}`, {}, async () => [
      { kind: "resource_grants", resource_id: channelId, expected_revision: channel.revision,
        grants: [{ principal_type: "actor", principal_id: actor(agentNpub), read: true, write: true, manage: false }] },
      rowOperation("inbox_bindings", bindingId, { assigned_cos_actor_id: actor(agentNpub), assigned_cos_npub: agentNpub,
        assigned_cos_display_name: "Chief of Staff", assignment_revision: next, runtime_kind: "autopilot",
        provisioning_state: "active" }, undefined, String(binding.row_version)),
    ]);
  }

  /** The owner's signed capture: root kind 33358 message (mentioning `mention` if any) plus its capture item. */
  async function capture(channelId: string, key: string, mention: string | null, disposition = "active") {
    const written = (await f.writer.message({
      key, channelId,
      body: mention ? `@[Chief of Staff](mention:agent:${mention}) ${key} thoughts` : `${key} thoughts`,
      mentions: mention ? [{ type: "agent", npub: mention, label: "Chief of Staff" }] : [],
      authorize: async () => {},
    })).results as JsonRecord[];
    const message = written.find((r) => r.table === "messages")!.row as JsonRecord;
    const threadId = String((written.find((r) => r.table === "threads")!.row as JsonRecord).id);
    const captureId = randomUUID();
    await f.writer.transaction(`capture-item:${key}`, {}, async () => [
      rowOperation("capture_items", captureId, { source_message_id: message.id, source_thread_id: threadId, source_row_version: "1",
        captured_at: new Date().toISOString(), processing_generation: "1", disposition }, channelId),
    ]);
    return { captureId, messageId: String(message.id), threadId, eventId: String(JSON.parse(String(message.instruction_event_json)).id) };
  }

  /** Only the model process boundary is simulated; trusted context still comes from the dispatch adapter. */
  function sessions() {
    const records: any[] = [];
    const service = {
      createForApp: async (input: any, authorize: () => Promise<{ ownerNpub: string; metadata: JsonRecord }>) => {
        const context = await authorize();
        const record = { dispatchId: randomUUID(), workerSessionId: `session-${records.length + 1}`, state: "running",
          terminalStatus: null as string | null, terminalMessage: null as string | null, prompt: input.prompt, name: input.name,
          reportingContext: input.reportingContext, ownerNpub: context.ownerNpub, metadata: context.metadata };
        records.push(record);
        return record;
      },
    };
    const complete = (record: any) => {
      const ctx = record.reportingContext.inboxContext;
      record.terminalStatus = "completed";
      record.terminalMessage = JSON.stringify({ ...contract.valid_proposal, capture_item_id: ctx.captureItemId,
        processing_generation: ctx.processingGeneration, source_message_id: ctx.sourceMessageId,
        source_row_version: ctx.sourceRowVersion, assignment_revision: ctx.assignmentRevision });
    };
    return { records, service, dispatches: { list: () => records }, complete };
  }

  /** The production composition for one enrolled Inbox subscription. */
  function runtime(key: Uint8Array, channelId: string, rosterId: string, s: ReturnType<typeof sessions>,
    databasePath = join(f.root, `${randomUUID()}.sqlite`)) {
    const binding = bound(key, channelId);
    return new AmbulandoRuntime({
      binding, currentBinding: () => binding, signer: signer(key), rosterId,
      local: () => ({ ...local(npub(key)), agentType: "codex" as any, directory: f.root }),
      databasePath, subscriptionId: `inbox-${rosterId}`,
      sessions: s.service as any, dispatches: s.dispatches as any, fetchImpl: f.fetchImpl,
      // The simulated session host witnesses its own running session.
      witness: async (record) => ({ sessionId: record.workerSessionId, owned: true, state: "working" }),
    });
  }

  const rows = (table: string, channelId: string) => f.owner.rows(table, [{ column: "container_id", op: "eq", value: channelId }]);
  return { npub, agentClient, actor, ownerActor, local, enroll, inbox, reassign, capture, sessions, runtime, rows };
}

(enabled ? test : test.skip)(
  "DM enrollment cannot authorize Inbox; exact owner-approved Inbox enrollment -> signed capture -> preparation -> saved Ready",
  async () => {
    const f = await coreTestFixture();
    try {
      const h = await harness(f);
      const botActor = h.actor(f.botNpub);
      const localProfile = () => h.local(f.botNpub);

      // Owner <-> agent DM with a valid channel enrollment.
      const dmId = randomUUID();
      await f.writer.transaction("dm", {}, async () => [
        { kind: "resource_create", resource_id: dmId, parent_resource_id: null, inherit_permissions: [] },
        rowOperation("channels", dmId, { name: "Chief of Staff", kind: "dm",
          metadata_json: JSON.stringify({ participant_npubs: [f.ownerNpub, f.botNpub].sort() }) }, dmId),
      ]);
      const dmEnrollment = await h.enroll(dmId, f.botNpub, "dm");
      const { channelId: inboxId, bindingId } = await h.inbox(f.botNpub);
      const { captureId, messageId } = await h.capture(inboxId, "inbox-capture-1", f.botNpub);
      const [mention] = await h.agentClient(f.botKey).rows("message_mentions", [{ column: "message_id", op: "eq", value: messageId }]);
      expect(mention?.mentioned_npub).toBe(f.botNpub);
      const preparations = () => h.rows("capture_preparations", inboxId);
      const unusedDispatch = {
        submit: async () => { throw new Error("A DM enrollment must never dispatch Inbox work"); },
        reconcile: async () => null,
      };

      // 1. The DM enrollment itself is valid...
      const dmAuthority = new AmbulandoRuntimeAuthority(h.agentClient(f.botKey, dmId), localProfile, dmEnrollment.rosterId);
      expect((await dmAuthority.binding()).producer.parent_resource_id).toBe(dmId);
      // ...but a workspace-wide intake under it rejects the Inbox capture source.
      const wideClient = h.agentClient(f.botKey);
      const wideAuthority = new AmbulandoRuntimeAuthority(wideClient, localProfile, dmEnrollment.rosterId);
      const wide = new AmbulandoMessageConsumer(wideClient, f.store(), wideAuthority, unusedDispatch);
      await expect(wide.verify(String(mention!.id))).rejects.toMatchObject({ code: "runtime_source_channel_mismatch" });
      await wide.pollOnce();
      // A DM-bound intake never considers another channel's mention.
      const dmConsumer = new AmbulandoMessageConsumer(h.agentClient(f.botKey, dmId), f.store(), dmAuthority, unusedDispatch);
      await dmConsumer.pollOnce();
      // Claiming the Inbox channel with the DM roster is refused outright.
      await expect(new AmbulandoRuntimeAuthority(h.agentClient(f.botKey, inboxId), localProfile, dmEnrollment.rosterId).binding())
        .rejects.toMatchObject({ code: "runtime_binding_invalid" });
      expect(await preparations()).toHaveLength(0);

      // 2. Exact owner-approved enrollment on the Inbox channel.
      const inboxEnrollment = await h.enroll(inboxId, f.botNpub, "inbox");
      const client = h.agentClient(f.botKey, inboxId);
      const authority = new AmbulandoRuntimeAuthority(client, localProfile, inboxEnrollment.rosterId);
      const store = f.store();
      const writer = new AmbulandoWriter(client, store, async (template) => finalizeEvent(template, f.botKey));
      const producer = new AmbulandoPersonalInboxProducer(client, writer);
      const s = h.sessions();
      let consumer!: AmbulandoMessageConsumer;
      const dispatch = new AmbulandoSessionDispatch(client, authority, s.service as any, s.dispatches as any,
        () => ({ ...localProfile(), agentType: "codex" as any, directory: f.root }), (source) => consumer.verifyRetained(source),
        writer, undefined, "inbox-subscription", producer);
      consumer = new AmbulandoMessageConsumer(client, store, authority, dispatch);
      await consumer.pollOnce();
      expect(s.records).toHaveLength(1);
      const record = s.records[0];
      expect(record.name).toBe("Personal Inbox preparation");
      expect(record.reportingContext.completionMode).toBe("structured_inbox_proposal");
      expect(record.ownerNpub).toBe(f.ownerNpub);
      expect(record.prompt).toContain("processing-inbox.v1");
      expect((await preparations()).map((row) => row.status)).toEqual(["preparing"]);
      expect(record.reportingContext.inboxContext).toMatchObject({ channelId: inboxId, bindingId, captureItemId: captureId,
        sourceMessageId: messageId, assignedCosNpub: f.botNpub });
      s.complete(record);
      await consumer.drain();

      // Saved Ready, read back by the owner under current access.
      const [ready] = await preparations();
      expect(ready!.status).toBe("ready");
      expect(ready!.created_by_actor_id).toBe(botActor);
      const proposal = await f.owner.row("capture_proposals", String(ready!.proposal_id));
      expect(proposal.created_by_actor_id).toBe(botActor);
      const options = await f.owner.rows("proposal_options", [{ column: "proposal_id", op: "eq", value: String(ready!.proposal_id) }]);
      expect(options).toHaveLength(contract.valid_proposal.options.length);
      verifyProposalAuthorAndAssignment(proposal, await f.owner.row("inbox_bindings", bindingId),
        await f.owner.row("capture_items", captureId), await f.owner.authority());

      // Replay is idempotent: no second session, preparation or proposal.
      await consumer.pollOnce();
      expect(s.records).toHaveLength(1);
      expect(await preparations()).toHaveLength(1);
      expect(await h.rows("capture_proposals", inboxId)).toHaveLength(1);
    } finally {
      await f.stop();
    }
  },
  180_000,
);

(enabled ? test : test.skip)(
  "owner assignment admits unassigned and earlier-agent captures from their original signatures; the old agent is fenced",
  async () => {
    const f = await coreTestFixture();
    try {
      const h = await harness(f);
      const first = f.botNpub, second = f.otherNpub;
      const { channelId: inboxId, bindingId } = await h.inbox(null);
      const grants = async (id: string) => ((await f.owner.request("GET", `/resources/${id}/grants`)).grants as JsonRecord[])
        .map((g) => [g.principal_id, g.read, g.write, g.manage]);
      const ready = async (assignment: string) => (await h.rows("capture_preparations", inboxId))
        .filter((row) => String(row.assignment_revision) === assignment);

      // Captured while unassigned: no mention of any agent.
      const unassigned = await h.capture(inboxId, "unassigned-capture", null);
      const capturedBefore = await f.owner.row("capture_items", unassigned.captureId);

      // As the app does: enroll the chosen agent on the Inbox, then assign it (replacing the grant list).
      const firstEnrollment = await h.enroll(inboxId, first, "first");
      await h.reassign(inboxId, bindingId, first);
      expect(await grants(inboxId)).toEqual([[h.actor(first), true, true, false]]);
      const firstSessions = h.sessions();
      const firstStore = join(f.root, "first-agent.sqlite");
      const firstRuntime = h.runtime(f.botKey, inboxId, firstEnrollment.rosterId, firstSessions, firstStore);
      await firstRuntime.pollOnce();
      expect(firstSessions.records).toHaveLength(1);
      const recovered = firstSessions.records[0];
      // The original owner signature is the source; nothing is re-signed or rewritten.
      expect(recovered.reportingContext.source).toMatchObject({ intake: "inbox_assignment", eventId: unassigned.eventId,
        messageId: unassigned.messageId, authorNpub: f.ownerNpub, recipientNpub: first, rowVersion: "1" });
      firstSessions.complete(recovered);
      await firstRuntime.pollOnce();
      expect((await ready("1")).map((row) => [row.capture_item_id, row.status])).toEqual([[unassigned.captureId, "ready"]]);

      // A capture mentioning the first agent is claimed but not finished; another was already processed.
      const pending = await h.capture(inboxId, "pending-capture", first);
      const processed = await h.capture(inboxId, "processed-capture", null, "processed");
      await firstRuntime.pollOnce();
      expect(firstSessions.records).toHaveLength(2);
      expect((await ready("1")).find((row) => row.capture_item_id === pending.captureId)?.status).toBe("preparing");

      // Enroll then assign the second agent: the first loses the channel and its in-flight run cannot publish.
      const secondEnrollment = await h.enroll(inboxId, second, "second");
      await h.reassign(inboxId, bindingId, second);
      expect(await grants(inboxId)).toEqual([[h.actor(second), true, true, false]]);
      firstSessions.complete(firstSessions.records[1]);
      await expect(firstRuntime.pollOnce()).rejects.toBeDefined();
      // Draining revokes the stale admission instead of publishing it.
      await firstRuntime.consumer.drain();
      expect((await ready("1")).find((row) => row.capture_item_id === pending.captureId)?.status).toBe("preparing");
      expect((await h.rows("capture_proposals", inboxId)).filter((row) => row.created_by_actor_id === h.actor(first))).toHaveLength(1);

      const secondSessions = h.sessions();
      const secondRuntime = h.runtime(f.otherKey, inboxId, secondEnrollment.rosterId, secondSessions);
      await secondRuntime.pollOnce();
      // Both the earlier Ready and the earlier pending capture are prepared for the current assignment only.
      expect(secondSessions.records.map((r) => r.reportingContext.inboxContext.captureItemId).sort())
        .toEqual([unassigned.captureId, pending.captureId].sort());
      for (const record of secondSessions.records) {
        expect(record.reportingContext.inboxContext).toMatchObject({ assignmentRevision: "2", assignedCosNpub: second });
        secondSessions.complete(record);
      }
      await secondRuntime.pollOnce();
      const current = await ready("2");
      expect(current.map((row) => row.status)).toEqual(["ready", "ready"]);
      expect(new Set(current.map((row) => row.created_by_actor_id))).toEqual(new Set([h.actor(second)]));
      for (const row of current) {
        const proposal = await f.owner.row("capture_proposals", String(row.proposal_id));
        verifyProposalAuthorAndAssignment(proposal, await f.owner.row("inbox_bindings", bindingId),
          await f.owner.row("capture_items", String(row.capture_item_id)), await f.owner.authority());
      }
      // Earlier preparations and the captures themselves are preserved; processed work is never prepared.
      expect((await ready("1")).map((row) => row.status).sort()).toEqual(["preparing", "ready"]);
      const capturedAfter = await f.owner.row("capture_items", unassigned.captureId);
      for (const column of ["captured_at", "source_message_id", "source_row_version", "processing_generation", "disposition", "row_version"])
        expect(capturedAfter[column]).toEqual(capturedBefore[column]);
      expect((await h.rows("capture_preparations", inboxId)).some((row) => row.capture_item_id === processed.captureId)).toBe(false);

      // Replay adds nothing.
      await secondRuntime.pollOnce();
      expect(secondSessions.records).toHaveLength(2);
      expect(await ready("2")).toHaveLength(2);

      // Back to the first agent, on its original local store where the pending capture's mention was
      // already admitted: the new assignment still prepares both captures again.
      firstRuntime.close();
      const returnEnrollment = await h.enroll(inboxId, first, "first-again");
      await h.reassign(inboxId, bindingId, first);
      const returnSessions = h.sessions();
      const returned = h.runtime(f.botKey, inboxId, returnEnrollment.rosterId, returnSessions, firstStore);
      await expect(secondRuntime.pollOnce()).rejects.toBeDefined();
      for (const revision of ["3", "4"]) {
        const before = returnSessions.records.length;
        await returned.pollOnce();
        const fresh = returnSessions.records.slice(before);
        expect(fresh.map((r) => r.reportingContext.inboxContext.captureItemId).sort())
          .toEqual([unassigned.captureId, pending.captureId].sort());
        for (const record of fresh) {
          expect(record.reportingContext.inboxContext).toMatchObject({ assignmentRevision: revision, assignedCosNpub: first });
          returnSessions.complete(record);
        }
        await returned.pollOnce();
        expect((await ready(revision)).map((row) => row.status)).toEqual(["ready", "ready"]);
        // Then a same-agent revision bump (for example re-approval) prepares again for the new revision.
        if (revision === "3") await h.reassign(inboxId, bindingId, first);
      }
      // Earlier Ready preparations stay as they were and never satisfy a later assignment.
      expect((await ready("2")).map((row) => row.status)).toEqual(["ready", "ready"]);
      await returned.pollOnce();
      expect(returnSessions.records).toHaveLength(4);
      returned.close(); secondRuntime.close();
    } finally {
      await f.stop();
    }
  },
  240_000,
);
