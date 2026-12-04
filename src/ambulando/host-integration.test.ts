import { writeRuntimeGolden } from "./runtime-golden-test-fixture";
import { expect, test } from "bun:test";
import { coreTestFixture } from "./core-test-fixture";
import { AmbulandoWriter } from "./writer";
import { AmbulandoMessageConsumer } from "./message-consumer";
import { AppDataError } from "../app-data/client";

const enabled =
  process.env.WINGMAN_ISOLATED_RUNTIME_TESTS === "1" &&
  Boolean(
    process.env.AMBULANDO_CORE_FIXTURE_SCRIPT &&
      process.env.AMBULANDO_CORE_SCHEMA_PATH,
  );
(enabled ? test : test.skip)(
  "composed runtime uses actual broker, enrollment, dispatch queue, signed activity, tasks and final reply",
  async () => {
    const f = await coreTestFixture();
    let runtime: import("./composition").AmbulandoRuntime | undefined;
    let host: import("./host").AppConsumerHost | undefined;
    try {
      const { hostTestFixture } = await import("./host-test-fixture");
      const { finalizeEvent, getPublicKey } = await import("nostr-tools");
      const {
        host: actualHost,
        runtime: actualRuntime,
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
        executions,
        waitForPoll,
      } = await hostTestFixture(f);
      host = actualHost;
      runtime = actualRuntime;
      expect(await firstPoll).toBe(
        "Synthetic lost submission response after durable dispatch",
      );
      expect(runtime.store.pending(binding)[0]?.state).toBe("submitting");
      const recoveryPoll = waitForPoll();
      host.stop(subscriptionId);
      host.start(subscriptionId);
      runtime = host.runtime(subscriptionId)!;
      expect(await recoveryPoll).toBeNull();
      expect(runtime.store.pending(binding)[0]?.state).toBe("accepted");
      expect(executions()).toBe(1);
      expect(host.status(subscriptionId).running).toBe(true);
      await runtime.pollOnce();
      expect(executions()).toBe(1);
      const otherWriter = new AmbulandoWriter(
        f.other,
        f.store(),
        async (event) => finalizeEvent(event, f.otherKey),
      );
      await otherWriter.message({
        key: "confused-deputy",
        channelId: f.channelId,
        body: `@[Bot](mention:agent:${f.botNpub}) Valid member without local instructor authority`,
        mentions: [{ type: "agent", npub: f.botNpub, label: "Bot" }],
        authorize: async () => {},
      });
      await runtime.pollOnce();
      expect(executions()).toBe(1);
      const record = dispatches.list()[0]!;
      expect(
        queue.getSessionQueue(record.workerSessionId)[0]?.content,
      ).toContain("synthetic task");
      expect(
        sessions.get(record.workerSessionId).metadata.ambulandoFreshBinding
          .profile,
      ).toBe("fresh_app");
      const original = record.reportingContext
        .source as import("./message-source").VerifiedMessageSource;
      const { editTestMessage } = await import("./source-edit-test-fixture");
      await editTestMessage(
        f,
        original.messageId,
        original.body + " (ordinary retained-recipient edit)",
      );
      await runtime.consumer.verifyRetained(original);
      await runtime.pollOnce();
      expect(executions()).toBe(1);
      const activities = await f.owner.rows("agent_activities");
      expect(activities).toHaveLength(1);
      expect(activities[0]!.state).toBe("queued");
      const event = JSON.parse(
        String(activities[0]!.metadata_json),
      ).runtime_event;
      expect((await import("nostr-tools")).verifyEvent(event)).toBe(true);
      expect(event.pubkey).toBe(getPublicKey(f.botKey));
      await runtime.tasks.create({
        key: "actual-tool",
        channelId: f.channelId,
        title: "Synthetic task",
      });
      const task = (await runtime.tasks.list(f.channelId))[0]!;
      await runtime.tasks.patch(
        String(task.id),
        String(task.row_version),
        { state: "in_progress" },
        "state",
      );
      await runtime.tasks.comment(
        String(task.id),
        "Synthetic tool comment",
        "comment",
      );
      expect(await runtime.tasks.comments(String(task.id))).toHaveLength(1);
      await runtime.tasks.assign(String(task.id), f.botNpub, "assign");
      expect(
        (await runtime.tasks.read(String(task.id))).assigned_to_actor_id,
      ).toBe(actor.actor_id);
      await runtime.tasks.assign(String(task.id), f.otherNpub, "reassign");
      expect(
        (await runtime.tasks.read(String(task.id))).assigned_to_actor_id,
      ).not.toBe(actor.actor_id);
      await runtime.tasks.assign(String(task.id), null, "unassign");
      expect(
        (await runtime.tasks.read(String(task.id))).assigned_to_actor_id,
      ).toBeNull();
      const { createFreshAppToolHandler } = await import("./session-tools"),
        { appConsumerPolicy } = await import("../signing/app-consumer-policy");
      const child = broker.issueSessionCapability({
        sessionId: record.workerSessionId,
        ownerNpub: f.ownerNpub,
        profileId: "synthetic-profile",
        botNpub: f.botNpub,
        workspaceId: binding.workspaceId,
        policy: appConsumerPolicy(binding, 600),
      });
      const helper = createFreshAppToolHandler({
        host: () => host!,
        broker,
        session: (id) => sessions.get(id) ?? null,
      });
      const toolRequest = new Request(
        "https://synthetic-autopilot.example/api/mcp/wingman/flightdeck",
        { headers: { authorization: `Bearer ${child.token}` } },
      );
      const toolResult = await helper(
        record.workerSessionId,
        "task_list",
        { clientRequestId: "actual-helper-tool" },
        toolRequest,
      );
      expect(toolResult?.status).toBe(200);
      expect((await toolResult!.json()).ok).toBe(true);
      let commentary = await f.owner.rows("agent_activity_commentary");
      expect(commentary).toHaveLength(2);
      for (const row of commentary) {
        const event = JSON.parse(String(row.metadata_json)).runtime_event;
        expect((await import("nostr-tools")).verifyEvent(event)).toBe(true);
        const tuple = JSON.parse(event.content);
        expect(tuple).toHaveLength(20);
        expect(tuple[11]).toBe(row.activity_id);
        expect(tuple[15]).toBe(String(row.sequence));
      }
      await helper(
        record.workerSessionId,
        "task_list",
        { clientRequestId: "actual-helper-tool" },
        toolRequest,
      );
      expect(await f.owner.rows("agent_activity_commentary")).toHaveLength(2);
      const commentUnavailable=await helper(record.workerSessionId,"task_comment",{taskId:task.id,body:"Agent comment execution is unavailable",mentions:[{type:"agent",npub:f.otherNpub,label:"Other"}]},toolRequest);
      expect(commentUnavailable?.status).toBe(409);expect((await commentUnavailable!.json()).code).toBe("fresh_comment_agent_execution_unavailable");
      const actualRequest = runtime.client.request.bind(runtime.client);
      let loseCommentary = true;
      runtime.client.request = async (method, suffix, body) => {
        if (
          loseCommentary &&
          suffix === "/resources/transaction" &&
          Array.isArray(body?.ops) &&
          body.ops.some((op: any) => op.table === "agent_activity_commentary")
        ) {
          loseCommentary = false;
          throw new Error(
            "Synthetic lost commentary request before core commit",
          );
        }
        return actualRequest(method, suffix, body);
      };
      await expect(
        runtime.commentary.tool(
          record,
          original,
          "lost-earlier",
          "synthetic_fence_tool",
          "started",
        ),
      ).rejects.toThrow("Synthetic lost commentary");
      runtime.client.request = actualRequest;
      await runtime.commentary.tool(
        record,
        original,
        "later-commit",
        "synthetic_fence_tool",
        "completed",
      );
      const commentRecovery = waitForPoll();
      host.stop(subscriptionId);
      host.start(subscriptionId);
      runtime = host.runtime(subscriptionId)!;
      expect(await commentRecovery).toBeNull();
      await runtime.commentary.tool(
        record,
        original,
        "lost-earlier",
        "synthetic_fence_tool",
        "started",
      );
      commentary = await f.owner.rows("agent_activity_commentary");
      expect(
        commentary.map((row) => Number(row.sequence)).sort((a, b) => a - b),
      ).toEqual([1, 2, 3, 4]);
      expect(
        (
          await f.owner.row(
            "agent_activities",
            String(commentary[0]!.activity_id),
          )
        ).commentary_head_seq,
      ).toBe("4");
      if (process.env.AMBULANDO_PROTOCOL_GOLDEN_PATH)
        await writeRuntimeGolden(process.env.AMBULANDO_PROTOCOL_GOLDEN_PATH, {
          contract: "ambulando-runtime-golden-v1",
          capturedAt: new Date().toISOString(),
          binding,
          source: original,
          currentMessage: await f.owner.row("messages", original.messageId),
          messageHistory: await f.owner.request(
            "GET",
            `/tables/messages/rows/${original.messageId}/history?after_version=0&limit=100`,
          ),
          directory: await f.owner.authority(),
          connection: await f.owner.row("autopilot_connections", connectionId),
          roster: await f.owner.row("workspace_agents", rosterId),
          resources: await f.owner.request("GET", "/resources/graph"),
          activity: (await f.owner.rows("agent_activities"))[0],
          commentary,
          comment: (await f.owner.rows("task_comments"))[0],
        });
      broker.revokeSession(record.workerSessionId);
      expect(
        (
          await helper(
            record.workerSessionId,
            "task_list",
            { clientRequestId: "revoked-child" },
            toolRequest,
          )
        )?.status,
      ).toBe(409);
      dispatches.update(record.dispatchId, {
        terminalStatus: "completed",
        terminalMessage: "Synthetic agent completed its task",
        state: "closed",
      });
      await runtime.consumer.drain();
      expect(executions()).toBe(1);
      expect(
        (await f.owner.rows("messages")).filter(
          (row) => row.body === "Synthetic agent completed its task",
        ),
      ).toHaveLength(1);
      expect((await f.owner.rows("agent_activities"))[0]!.state).toBe(
        "completed",
      );
      expect(host.status(subscriptionId).running).toBe(true);
      await runtime.pollOnce();
      expect(executions()).toBe(1);
      await f.writer.message({
        key: "second-live-work",
        channelId: f.channelId,
        body: `@[Bot](mention:agent:${f.botNpub}) Synthetic live revoke check`,
        mentions: [{ type: "agent", npub: f.botNpub, label: "Bot" }],
        authorize: async () => {},
      });
      await runtime.pollOnce();
      expect(executions()).toBe(2);
      const live = (await f.owner.rows("agent_activities")).find(
        (row) => row.state === "queued",
      )!;
      expect(live.lease_health).toBe("live");
      const producerGraph = await f.owner.request("GET", "/resources/graph"),
        producerResource = (producerGraph.resources as any[]).find(
          (row) => row.id === producerId,
        );
      await f.writer.transaction("revoke-producer-write-only", {}, async () => [
        {
          kind: "resource_grants",
          resource_id: producerId,
          expected_revision: producerResource.revision,
          grants: [
            {
              principal_type: "actor",
              principal_id: actor.actor_id,
              read: true,
              write: false,
              manage: false,
            },
          ],
        },
      ]);
      const afterProducer = await f.owner.request("GET", "/resources/graph"),
        revision = (afterProducer.resources as any[]).find(
          (row) => row.id === producerId,
        ).revision;
      expect(
        JSON.parse(
          JSON.parse(String(live.metadata_json)).runtime_event.content,
        )[17],
      ).not.toBe(String(revision));
      expect(await f.bot.row("messages", original.messageId)).toMatchObject({
        id: original.messageId,
      });
      const retainedHistory = await f.owner.rows("agent_activity_commentary");
      expect(retainedHistory).toHaveLength(4);
      for (const row of retainedHistory)
        expect(
          (await import("nostr-tools")).verifyEvent(
            JSON.parse(String(row.metadata_json)).runtime_event,
          ),
        ).toBe(true);
      if (process.env.AMBULANDO_PROTOCOL_GOLDEN_PATH) {
        const path = process.env.AMBULANDO_PROTOCOL_GOLDEN_PATH,
          golden = await Bun.file(path).json();
        const liveSourceId = JSON.parse(
          String(live.metadata_json),
        ).source_message_id;
        await writeRuntimeGolden(path, {
          ...golden,
          producerRevoked: {
            capturedAt: new Date().toISOString(),
            graph: afterProducer,
            grants: await f.owner.request(
              "GET",
              `/resources/${producerId}/grants`,
            ),
            liveActivity: live,
            liveSource: await f.owner.row("messages", liveSourceId),
            commentary: retainedHistory,
            sourceReadable: true,
          },
        });
      }
      await expect(
        runtime.commentary.tool(
          record,
          original,
          "after-revoke",
          "synthetic_fence_tool",
          "started",
        ),
      ).rejects.toThrow("runtime_producer_resource_invalid");
      const graph = await f.owner.request("GET", "/resources/graph"),
        channel = (graph.resources as any[]).find(
          (row) => row.id === f.channelId,
        );
      await f.writer.transaction("revoke-actual-source", {}, async () => [
        {
          kind: "resource_grants",
          resource_id: f.channelId,
          expected_revision: channel.revision,
          grants: [],
        },
      ]);
      await expect(
        f.bot.row("messages", original.messageId),
      ).rejects.toMatchObject({ status: 404 });
      await expect(runtime.consumer.verifyRetained(original)).rejects.toThrow();
      await expect(runtime.pollOnce()).rejects.toThrow();
      host.stop(subscriptionId);
      expect(host.status(subscriptionId).running).toBe(false);
      runtime = undefined;
      foundation.configurations.close();
    } finally {
      if (host) host.shutdown();
      else runtime?.close();
      await f.stop();
    }
  },
  120_000,
);
