import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AmbulandoPersonalInboxProducer,
  canonicalProposalDigest,
  loadProcessingInboxSkill,
  parseStructuredProposalOutput,
  validatePersonalInboxProposal,
  verifyProposalAuthorAndAssignment,
} from "./personal-inbox";
import { AmbulandoConsumerStore } from "./consumer-store";
import { AmbulandoMessageConsumer } from "./message-consumer";
import { AmbulandoSessionDispatch } from "./session-dispatch";
import type { VerifiedMessageSource } from "./message-source";
import { AppDataError, type JsonRecord } from "../app-data/client";
import { nameUuid } from "./stable-id";

const fixturePath = join(import.meta.dir, "fixtures/personal-inbox-contract-v1.json");
const sharedFixtures = JSON.parse(readFileSync(fixturePath, "utf8"));

describe("Personal Inbox canonical contract & fixtures (org.ambulando.personal-inbox.v1)", () => {
  test("validates canonical shared proposal fixture and produces deterministic SHA-256 digest", () => {
    const validated = validatePersonalInboxProposal(sharedFixtures.valid_proposal);
    expect(validated.options).toHaveLength(3);
    expect(validated.options[0]!.is_recommendation).toBe(true);
    expect(validated.options[2]!.is_chat_handoff).toBe(true);
    expect(validated.content_sha256).toBe(
      "bc43dc297dd81bca1a7c9a6efba7374f433f370305ce388e08657644f45d0298",
    );
    // Re-keyed object must produce identical digest
    const reordered = {
      ...sharedFixtures.valid_proposal,
      options: [...sharedFixtures.valid_proposal.options].reverse(),
    };
    const validatedReordered = validatePersonalInboxProposal(reordered);
    expect(validatedReordered.content_sha256).toBe(validated.content_sha256);
    expect(canonicalProposalDigest(validated)).toBe(validated.content_sha256);
  });

  test("rejects every invalid proposal fixture case explicitly", () => {
    for (const invalid of sharedFixtures.invalid_proposals) {
      const candidate = structuredClone(sharedFixtures.valid_proposal);
      if (invalid.case === "missing_chat_handoff_option") {
        candidate.options = candidate.options.filter(
          (o: any) => !o.is_chat_handoff,
        );
      } else if (invalid.option_patch) {
        Object.assign(candidate.options[0], invalid.option_patch);
      }
      expect(() => validatePersonalInboxProposal(candidate)).toThrow(
        invalid.expected_error,
      );
    }
  });

  test("rejects prose-only output and raw JSON commentary", () => {
    expect(() =>
      parseStructuredProposalOutput("I saved the proposal for you!"),
    ).toThrow("invalid_structured_proposal");
    const wrapped = "```json\n" + JSON.stringify(sharedFixtures.valid_proposal) + "\n```";
    const parsed = parseStructuredProposalOutput(wrapped);
    expect(validatePersonalInboxProposal(parsed).options).toHaveLength(3);

    const rawJsonCommentary = {
      ...sharedFixtures.valid_proposal,
      commentary: '{"raw":"json"}',
    };
    expect(() => validatePersonalInboxProposal(rawJsonCommentary)).toThrow(
      "raw_json_commentary_forbidden",
    );
  });

  test("authoritative provenance verification rejects foreign-contributor spoofed and stale-revision proposals", () => {
    const binding = {
      assigned_cos_actor_id: "actor-rick",
      assigned_cos_npub: sharedFixtures.canonical_ids.cos_npub,
      assignment_revision: "2",
    };
    const capture = {
      processing_generation: "1",
      source_row_version: "1",
    };
    const directory = [
      { actor_id: "actor-rick", npub: sharedFixtures.canonical_ids.cos_npub },
      { actor_id: "actor-rogue", npub: "npub1rogue00000000000000000000000000000000000000000000000000" },
    ];
    const good = {
      created_by_actor_id: "actor-rick",
      preparing_actor_npub: sharedFixtures.canonical_ids.cos_npub,
      assignment_revision: "2",
      processing_generation: "1",
      source_row_version: "1",
    };
    expect(() =>
      verifyProposalAuthorAndAssignment(good, binding, capture, directory),
    ).not.toThrow();

    // Foreign contributor spoofing Rick's npub
    expect(() =>
      verifyProposalAuthorAndAssignment(
        { ...good, created_by_actor_id: "actor-rogue" },
        binding,
        capture,
        directory,
      ),
    ).toThrow("inbox_proposal_provenance_invalid");

    // Stale assignment_revision (1 instead of 2)
    expect(() =>
      verifyProposalAuthorAndAssignment(
        { ...good, assignment_revision: "1" },
        binding,
        capture,
        directory,
      ),
    ).toThrow("inbox_proposal_provenance_invalid");
  });
});

describe("AmbulandoSessionDispatch Personal Inbox structured completion", () => {
  const workspaceId = sharedFixtures.canonical_ids.workspace_id;
  const appNpub = sharedFixtures.canonical_ids.app_npub;
  const ownerNpub = sharedFixtures.canonical_ids.owner_npub;
  const cosNpub = sharedFixtures.canonical_ids.cos_npub;
  const inboxChannelId = "66666666-6666-4666-8666-666666666666";
  const ordinaryChannelId = "77777777-7777-4777-8777-777777777777";
  const bindingId = "88888888-8888-4888-8888-888888888888";
  const captureItemId = sharedFixtures.valid_proposal.capture_item_id;
  const sourceMessageId = sharedFixtures.valid_proposal.source_message_id;
  const sourceThreadId = "99999999-9999-4999-8999-999999999999";
  const ownerActorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const cosActorId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  function makeHarness(runtimeKind: "autopilot" | "cloud" | null = "autopilot") {
    const tables = new Map<string, Map<string, JsonRecord>>();
    const put = (table: string, row: JsonRecord) => {
      let map = tables.get(table);
      if (!map) {
        map = new Map();
        tables.set(table, map);
      }
      map.set(String(row.id), row);
    };
    put("inbox_bindings", {
      id: bindingId,
      container_id: inboxChannelId,
      owner_actor_id: ownerActorId,
      owner_npub: ownerNpub,
      assigned_cos_actor_id: cosActorId,
      assigned_cos_npub: cosNpub,
      assignment_revision: "1",
      runtime_kind: runtimeKind,
      contract_version: 1,
      skill_version: "processing-inbox.v1",
      provisioning_state: "active",
      row_version: "1",
      deleted_at: null,
    });
    put("capture_items", {
      id: captureItemId,
      container_id: inboxChannelId,
      source_message_id: sourceMessageId,
      source_thread_id: sourceThreadId,
      source_row_version: "1",
      captured_at: "2026-12-07T03:00:00Z",
      processing_generation: "1",
      disposition: "active",
      row_version: "1",
      deleted_at: null,
    });

    const client = {
      binding: {
        origin: "https://fresh.example",
        workspaceId,
        appNpub,
        signerNpub: cosNpub,
        connectionId: "conn-1",
        serviceNpub: "npub1service",
      },
      guard: async () => {},
      row: async (table: string, id: string) => {
        const row = tables.get(table)?.get(id);
        if (!row) throw new AppDataError("unavailable", 404);
        return row;
      },
      rows: async (table: string, where?: { column: string; op: string; value: string }[]) => {
        const list = [...(tables.get(table)?.values() ?? [])];
        if (!where?.length) return list;
        return list.filter((row) =>
          where.every((w) => String(row[w.column]) === String(w.value)),
        );
      },
    };

    const postedMessages: any[] = [];
    const writer = {
      transaction: async (_key: string, _input: JsonRecord, prepare: () => Promise<JsonRecord[]>) => {
        const ops = await prepare();
        // Enforce CAS expected_row_version just like real Tower/Postgres
        for (const op of ops) {
          const table = String(op.table);
          const id = String(op.key);
          const expected = String(op.expected_row_version ?? "0");
          const prev = tables.get(table)?.get(id);
          if (expected === "0") {
            if (prev) throw new AppDataError("row_already_exists", 409);
          } else {
            if (!prev || String(prev.row_version) !== expected) {
              throw new AppDataError("row_conflict", 409);
            }
          }
        }
        const results: JsonRecord[] = [];
        for (const op of ops) {
          const table = String(op.table);
          const id = String(op.key);
          const prev = tables.get(table)?.get(id);
          const nextVersion = String(BigInt(prev?.row_version ?? "0") + 1n);
          const merged: JsonRecord = {
            ...(prev ?? {}),
            ...(op.data as JsonRecord),
            id,
            container_id: prev?.container_id ?? op.container_id,
            created_by_actor_id: prev?.created_by_actor_id ?? cosActorId,
            row_version: nextVersion,
            deleted_at: null,
          };
          put(table, merged);
          results.push({ kind: op.kind, table, key: id, row: merged });
        }
        return { status: "committed", results };
      },
      message: async (input: any) => {
        postedMessages.push(input);
        return { status: "committed", results: [{ table: "messages", row: { id: "msg-reply-1" } }] };
      },
    };

    const producer = new AmbulandoPersonalInboxProducer(client as any, writer as any);
    const dispatchRecords: any[] = [];
    const service = {
      createForApp: async (req: any) => {
        const rec = {
          dispatchId: `disp-${dispatchRecords.length + 1}`,
          workerSessionId: `sess-${dispatchRecords.length + 1}`,
          state: "running",
          terminalStatus: null as string | null,
          terminalMessage: null as string | null,
          prompt: req.prompt,
          name: req.name,
          reportingContext: req.reportingContext,
        };
        dispatchRecords.push(rec);
        return rec;
      },
    };
    const records = { list: () => dispatchRecords };
    const dispatch = new AmbulandoSessionDispatch(
      client as any,
      {} as any,
      service as any,
      records as any,
      () => ({
        installationId: "inst-1",
        serviceNpub: "npub1service",
        endpoint: "https://autopilot.example",
        agentNpub: cosNpub,
        profileId: "prof-1",
        managerNpub: ownerNpub,
        enabled: true,
        canInstruct: () => true,
        agentType: "codex" as any,
        directory: "/tmp",
      }),
      async () => {},
      writer as any,
      undefined,
      "sub-1",
      producer,
    );

    return { tables, client, writer, producer, dispatch, dispatchRecords, postedMessages, put };
  }

  const inboxSource: VerifiedMessageSource = {
    eventId: "ev-1",
    messageId: sourceMessageId,
    channelId: inboxChannelId,
    threadId: sourceThreadId,
    rowVersion: "1",
    authorNpub: ownerNpub,
    recipientNpub: cosNpub,
    body: `@[Rick](mention:agent:${cosNpub}) Q3 partner brief thoughts`,
    bodySha256: "abc",
  };

  test("structured completion validates, persists proposal + options + ready prep, reads back, and NEVER posts raw JSON to chat", async () => {
    const h = makeHarness("autopilot");
    const submitted = await h.dispatch.submit("intent-1", inboxSource);
    expect(submitted.sessionId).toBe("sess-1");
    expect(h.dispatchRecords[0].name).toBe("Personal Inbox preparation");
    expect(h.dispatchRecords[0].prompt).toContain("processing-inbox.v1");
    expect(h.dispatchRecords[0].prompt).toContain("BUNDLED SKILL (processing-inbox.v1)");
    expect(h.dispatchRecords[0].prompt).toContain("# Processing Inbox (v1)");
    expect(h.dispatchRecords[0].prompt).toContain("AUTHORITATIVE OUTPUT SCHEMA");
    expect(h.dispatchRecords[0].prompt).toContain("CANONICAL VALID EXAMPLE");
    expect(h.dispatchRecords[0].prompt).toContain("Do NOT execute proposed work");
    expect(h.dispatchRecords[0].reportingContext.completionMode).toBe("structured_inbox_proposal");

    // Unsupported skill version fails closed instead of guessing keys
    expect(() => loadProcessingInboxSkill("processing-inbox.v99")).toThrow(
      "unsupported_skill_version",
    );

    // Preparation row was claimed in 'preparing' state
    const prepsBefore = [...(h.tables.get("capture_preparations")?.values() ?? [])];
    expect(prepsBefore).toHaveLength(1);
    expect(prepsBefore[0]!.status).toBe("preparing");

    // Complete session with valid structured JSON proposal
    h.dispatchRecords[0].terminalStatus = "completed";
    h.dispatchRecords[0].terminalMessage = JSON.stringify(sharedFixtures.valid_proposal);
    const reconciled = await h.dispatch.reconcile("intent-1");
    expect(reconciled).toEqual({ state: "completed", sessionId: "sess-1" });

    // ZERO raw JSON messages posted to chat!
    expect(h.postedMessages).toHaveLength(0);

    // Persisted proposal, 3 options, and preparation status='ready' verified!
    const proposals = [...(h.tables.get("capture_proposals")?.values() ?? [])];
    const options = [...(h.tables.get("proposal_options")?.values() ?? [])];
    const prepsAfter = [...(h.tables.get("capture_preparations")?.values() ?? [])];
    expect(proposals).toHaveLength(1);
    expect(options).toHaveLength(3);
    expect(prepsAfter[0]!.status).toBe("ready");
    expect(prepsAfter[0]!.proposal_id).toBe(proposals[0]!.id);
  });

  test("invalid prose output fails preparation without posting raw text/JSON to chat", async () => {
    const h = makeHarness("autopilot");
    await h.dispatch.submit("intent-bad", inboxSource);
    h.dispatchRecords[0].terminalStatus = "completed";
    h.dispatchRecords[0].terminalMessage = "I saved a draft doc for you!";
    await expect(h.dispatch.reconcile("intent-bad")).rejects.toThrow("agent_execution_failed");
    expect(h.postedMessages).toHaveLength(0);
    const prep = [...(h.tables.get("capture_preparations")?.values() ?? [])][0]!;
    expect(prep.status).toBe("failed");
    expect(prep.error_code).toBe("invalid_structured_proposal");
  });

  test("ordinary chat channels remain completely unchanged and post normal final reply", async () => {
    const h = makeHarness("autopilot");
    const ordinarySource: VerifiedMessageSource = {
      ...inboxSource,
      channelId: ordinaryChannelId,
      messageId: "12345678-1234-4123-8123-123456789012",
      body: "Hello Rick in #general",
    };
    await h.dispatch.submit("intent-chat", ordinarySource);
    expect(h.dispatchRecords[0].reportingContext.completionMode).toBe("chat_reply");
    expect(h.dispatchRecords[0].prompt).toStartWith("Step 1: Load “Working with Ambulando and NStack”");
    expect(h.dispatchRecords[0].prompt).toEndWith("Hello Rick in #general");
    h.dispatchRecords[0].terminalStatus = "completed";
    h.dispatchRecords[0].terminalMessage = "Hi Pete!";
    const res = await h.dispatch.reconcile("intent-chat");
    expect(res?.state).toBe("completed");
    expect(h.postedMessages).toHaveLength(1);
    expect(h.postedMessages[0].body).toBe("Hi Pete!");
  });

  test("cloud-pinned Inbox binding is refused by Autopilot to prevent double host dispatch", async () => {
    const h = makeHarness("cloud");
    await expect(h.dispatch.submit("intent-cloud", inboxSource)).rejects.toThrow(
      "inbox_runtime_pinned_elsewhere",
    );
    expect(h.dispatchRecords).toHaveLength(0);
  });

  test("an assigned binding without a runtime is never routed to local Autopilot", async () => {
    const h = makeHarness(null);
    await expect(h.dispatch.submit("intent-no-runtime", inboxSource)).rejects.toThrow(
      "inbox_runtime_pinned_elsewhere",
    );
    expect(h.dispatchRecords).toHaveLength(0);
    expect(await h.producer.findUnclaimedCaptures(inboxChannelId)).toEqual([]);
  });

  test("stale assignment revision during publish rejects proposal and records failure", async () => {
    const h = makeHarness("autopilot");
    await h.dispatch.submit("intent-stale", inboxSource);
    // Simulate CoS reassignment bumping assignment_revision to 2 before worker completes
    const b = h.tables.get("inbox_bindings")!.get(bindingId)!;
    h.put("inbox_bindings", { ...b, assignment_revision: "2" });

    h.dispatchRecords[0].terminalStatus = "completed";
    h.dispatchRecords[0].terminalMessage = JSON.stringify(sharedFixtures.valid_proposal);
    await expect(h.dispatch.reconcile("intent-stale")).rejects.toThrow("agent_execution_failed");
    expect(h.tables.get("capture_proposals")?.size ?? 0).toBe(0);
    expect(h.postedMessages).toHaveLength(0);
  });

  test("outage recovery finds unclaimed and expired active captures in FIFO order while skipping ready ones", async () => {
    const h = makeHarness("autopilot");
    h.put("capture_items", {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      container_id: inboxChannelId,
      source_message_id: "aaaaaaaa-aaaa-4aaa-8aaa-bbbbbbbbbbb1",
      source_thread_id: sourceThreadId,
      source_row_version: "1",
      captured_at: "2026-11-01T08:00:00Z",
      processing_generation: "1",
      disposition: "active",
      row_version: "1",
      deleted_at: null,
    });
    // Mark first item as expired lease; original captureItem has no prep at all
    h.put("capture_preparations", {
      id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
      container_id: inboxChannelId,
      capture_item_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      processing_generation: "1",
      assignment_revision: "1",
      assigned_producer_actor_id: cosActorId,
      status: "preparing",
      lease_expires_at: "2026-12-01T00:00:00Z",
      deleted_at: null,
    });
    const recoverable = await h.producer.findUnclaimedCaptures(
      inboxChannelId,
      Date.parse("2026-12-07T03:30:00Z"),
    );
    expect(recoverable.map((r) => r.item.id)).toEqual([
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      captureItemId,
    ]);
  });

  test("duplicate intake cannot overwrite an unexpired preparing lease or spawn a second worker", async () => {
    const h = makeHarness("autopilot");
    // First intake claims lease and creates worker 1
    const first = await h.dispatch.submit("intent-worker-1", inboxSource);
    expect(first.sessionId).toBe("sess-1");
    expect(h.dispatchRecords).toHaveLength(1);

    // Second intake with different intentKey while lease is unexpired is refused BEFORE spawning worker 2
    await expect(
      h.dispatch.submit("intent-worker-2", inboxSource),
    ).rejects.toThrow("inbox_preparation_lease_held");
    expect(h.dispatchRecords).toHaveLength(1);

    // Lease row still belongs to worker 1 (never overwritten by worker 2!)
    const prep = [...(h.tables.get("capture_preparations")?.values() ?? [])][0]!;
    expect(prep.status).toBe("preparing");
    expect(prep.attempt_operation_id).toBe(nameUuid("ambulando:inbox:attempt:intent-worker-1"));
    expect(prep.row_version).toBe("1");

    // Once worker 1 completes and marks ready, a subsequent duplicate intake returns already-ready without spawning worker 2
    h.dispatchRecords[0].terminalStatus = "completed";
    h.dispatchRecords[0].terminalMessage = JSON.stringify(sharedFixtures.valid_proposal);
    await h.dispatch.reconcile("intent-worker-1");
    const afterReady = await h.dispatch.submit("intent-worker-3", inboxSource);
    expect(afterReady.sessionId.startsWith("already-ready:")).toBe(true);
    expect(h.dispatchRecords).toHaveLength(1);
  });

  test("consumer lifecycle pollOnce recovers offline captures & expired leases across host restart without duplicate workers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inbox-recovery-"));
    try {
      const dbPath = join(dir, "consumer.sqlite");
      const h = makeHarness("autopilot");
      const mentionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      h.put("message_mentions", {
        id: mentionId,
        container_id: inboxChannelId,
        message_id: sourceMessageId,
        mention_kind: "agent",
        mentioned_npub: cosNpub,
        deleted_at: null,
      });
      // Seed an expired lease from a previously crashed host process
      const prepId = (await h.producer.claimPreparation(
        (await h.producer.resolveCaptureContext(inboxSource))!,
        "crashed-attempt-0",
        -60_000, // already expired 1 minute ago
      )).preparationId;
      expect(h.tables.get("capture_preparations")!.get(prepId)!.status).toBe("preparing");

      // Wire full consumer client stubs mirroring AmbulandoRuntime.pollOnce()
      const consumerClient = {
        ...h.client,
        binding: { ...h.client.binding, channelId: inboxChannelId },
        ready: async () => {},
        request: async (_method: string, path: string) => {
          if (path === "/resources/graph") {
            return { workspace_id: workspaceId, app_npub: appNpub, access_revision: "1" };
          }
          if (path === "/sync") {
            // Empty delta: capture arrived before crash / cursor already passed it!
            return { rows: [], cursor: "cursor-after-restart", phase: "delta", has_more: false };
          }
          throw new AppDataError("unexpected_path", 404);
        },
        validateRow: (row: JsonRecord) => row,
      };
      const authority = { target: async () => ({}), directory: async () => [] };

      // Process 1 starts up after outage/crash and runs pollOnce()
      const store1 = new AmbulandoConsumerStore(dbPath);
      const consumer1 = new AmbulandoMessageConsumer(
        consumerClient as any,
        store1,
        authority as any,
        h.dispatch as any,
        undefined,
        undefined,
        async () => {
          await h.producer.recoverUnclaimedCaptures(
            inboxChannelId,
            async (id) => {
              expect(id).toBe(mentionId);
              return inboxSource;
            },
            (intentKey, source) =>
              store1.admitRecovered(consumerClient.binding as any, intentKey, source),
          );
        },
      );
      // Override consumer1.verify so execute() live-check validates our fixture mention cleanly
      (consumer1 as any).verify = async (id: string) => {
        expect(id).toBe(mentionId);
        return inboxSource;
      };

      await consumer1.pollOnce();
      // Recovered expired lease and spawned EXACTLY ONE worker!
      expect(h.dispatchRecords).toHaveLength(1);
      expect(h.dispatchRecords[0].prompt).toContain("# Processing Inbox (v1)");
      expect(h.tables.get("capture_preparations")!.get(prepId)!.row_version).toBe("2");

      // Second poll while worker is still running spawns ZERO duplicate workers!
      await consumer1.pollOnce();
      expect(h.dispatchRecords).toHaveLength(1);

      // Simulate host restart while worker finishes and returns structured proposal
      store1.close();
      h.dispatchRecords[0].terminalStatus = "completed";
      h.dispatchRecords[0].terminalMessage = JSON.stringify(sharedFixtures.valid_proposal);

      const store2 = new AmbulandoConsumerStore(dbPath);
      const consumer2 = new AmbulandoMessageConsumer(
        consumerClient as any,
        store2,
        authority as any,
        h.dispatch as any,
        undefined,
        undefined,
        async () => {
          await h.producer.recoverUnclaimedCaptures(
            inboxChannelId,
            async () => inboxSource,
            (intentKey, source) =>
              store2.admitRecovered(consumerClient.binding as any, intentKey, source),
          );
        },
      );
      (consumer2 as any).verify = async () => inboxSource;

      await consumer2.pollOnce();
      // Reconciled cleanly after restart: proposal published, 3 options saved, prep ready, ZERO chat leaks, still 1 worker!
      expect(h.dispatchRecords).toHaveLength(1);
      expect(h.postedMessages).toHaveLength(0);
      expect(h.tables.get("capture_proposals")?.size).toBe(1);
      expect(h.tables.get("proposal_options")?.size).toBe(3);
      expect(h.tables.get("capture_preparations")!.get(prepId)!.status).toBe("ready");

      // Another poll after ready spawns ZERO workers
      await consumer2.pollOnce();
      expect(h.dispatchRecords).toHaveLength(1);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
