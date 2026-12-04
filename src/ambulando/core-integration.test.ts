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
  "actual signed core message -> verified durable consumer -> simulated process -> actual signed reply",
  async () => {
    const f = await coreTestFixture();
    try {
      let targetEnabled = true;
      let executions = 0;
      const sourceWrite = await f.writer.message({
        key: "source",
        channelId: f.channelId,
        body: `@[Bot](mention:agent:${f.botNpub}) Inspect synthetic task`,
        mentions: [{ type: "agent", npub: f.botNpub, label: "Bot" }],
        authorize: async () => {},
      });
      expect(sourceWrite.status).toBe("committed");
      const mentions = await f.bot.rows("message_mentions", [
        { column: "mentioned_npub", op: "eq", value: f.botNpub },
      ]);
      expect(mentions).toHaveLength(1);
      const consumerStore = f.store();
      const sessions = new Map<
        string,
        { state: "accepted" | "completed"; sessionId: string }
      >();
      const authority = {
        directory: () => f.bot.authority(),
        target: async () => {
          if (!targetEnabled) throw new AppDataError("target_revoked");
        },
      };
      const writer = new AmbulandoWriter(
        f.bot,
        consumerStore,
        async (template) => {
          const { finalizeEvent } = await import("nostr-tools");
          return finalizeEvent(template, f.botKey);
        },
      );
      const consumer = new AmbulandoMessageConsumer(
        f.bot,
        consumerStore,
        authority,
        {
          reconcile: async (key) => sessions.get(key) ?? null,
          // Only the model/session process boundary is simulated. Persistence, envelopes and access are production core.
          submit: async (key, source) => {
            executions++;
            const receipt = {
              state: "accepted" as const,
              sessionId: "synthetic-process-1",
            };
            sessions.set(key, receipt);
            await writer.message({
              key: `reply:${source.eventId}`,
              channelId: source.channelId,
              threadId: source.threadId,
              body: "Synthetic process inspected the task.",
              authorize: async () => {
                await authority.target();
                const current = await consumer.verify(String(mentions[0]!.id));
                if (current.eventId !== source.eventId)
                  throw new Error("Source changed");
              },
            });
            return receipt;
          },
        },
      );
      await consumer.pollOnce();
      for (let i = 0; i < 10 && executions === 0; i++)
        await consumer.pollOnce();
      expect(executions).toBe(1);
      await consumer.pollOnce();
      expect(executions).toBe(1);
      const messages = await f.owner.rows("messages");
      expect(
        messages.some(
          (row) => row.body === "Synthetic process inspected the task.",
        ),
      ).toBe(true);
      const replies = messages.filter(
        (row) => row.body === "Synthetic process inspected the task.",
      );
      expect(replies).toHaveLength(1);
      expect(
        JSON.parse(String(replies[0]!.instruction_event_json)).pubkey,
      ).toBe((await import("nostr-tools")).getPublicKey(f.botKey));
      consumerStore.reset(f.bot.binding);
      await consumer.pollOnce();
      expect(executions).toBe(1);
      const otherStore = f.store();
      let otherExecutions = 0;
      await new AmbulandoMessageConsumer(
        f.other,
        otherStore,
        { directory: () => f.other.authority(), target: async () => {} },
        {
          submit: async () => {
            otherExecutions++;
            return { sessionId: "bad" };
          },
          reconcile: async () => null,
        },
      ).pollOnce();
      expect(otherExecutions).toBe(0);
      const { rowOperation } = await import("./writer");
      const hiddenChannel = crypto.randomUUID();
      await f.writer.transaction("hidden-root-resource", {}, async () => [
        {
          kind: "resource_create",
          resource_id: hiddenChannel,
          parent_resource_id: null,
          inherit_permissions: [],
        },
        rowOperation(
          "channels",
          hiddenChannel,
          {
            name: "Private synthetic root",
            kind: "channel",
            metadata_json: "{}",
          },
          hiddenChannel,
        ),
      ]);
      await f.writer.message({
        key: "private-root",
        channelId: hiddenChannel,
        body: "Synthetic private root",
        authorize: async () => {},
      });
      const hidden = (
        await f.owner.rows("messages", [
          { column: "container_id", op: "eq", value: hiddenChannel },
        ])
      )[0]!;
      await f.writer.message({
        key: "visible-branch",
        channelId: f.channelId,
        body: `@[Bot](mention:agent:${f.botNpub}) Branch with hidden root`,
        mentions: [{ type: "agent", npub: f.botNpub, label: "Bot" }],
        authorize: async () => {},
      });
      const branch = (await f.owner.rows("messages")).find(
        (row) =>
          row.body ===
          `@[Bot](mention:agent:${f.botNpub}) Branch with hidden root`,
      )!;
      const branchThread = await f.owner.row(
        "threads",
        String(branch.thread_id),
      );
      await f.writer.transaction("branch-parent-link", {}, async () => [
        rowOperation(
          "threads",
          String(branchThread.id),
          { parent_thread_id: hidden.thread_id, source_message_id: hidden.id },
          undefined,
          String(branchThread.row_version),
        ),
      ]);
      const branchMention = (
        await f.bot.rows("message_mentions", [
          { column: "message_id", op: "eq", value: branch.id },
        ])
      )[0]!;
      await expect(
        consumer.verify(String(branchMention.id)),
      ).rejects.toMatchObject({ status: 404 });
      await consumer.pollOnce();
      expect(executions).toBe(1);
      targetEnabled = false;
      await expect(consumer.pollOnce()).rejects.toThrow("target_revoked");
      expect(executions).toBe(1);
    } finally {
      await f.stop();
    }
  },
  120_000,
);

(enabled ? test : test.skip)(
  "actual explicit recipient grant -> atomic inbox sequence/receipt; duplicate and revocation fail safely",
  async () => {
    const f = await coreTestFixture();
    try {
      const { finalizeEvent } = await import("nostr-tools");
      const { notificationId, AmbulandoNotificationProducer } = await import(
        "./notification-producer"
      );
      const { rowOperation } = await import("./writer");
      const directory = await f.other.authority();
      const recipient = directory.find((actor) => actor.npub === f.otherNpub)!;
      const producer = directory.find((actor) => actor.npub === f.botNpub)!;
      const otherWriter = new AmbulandoWriter(
        f.other,
        f.store(),
        async (event) => finalizeEvent(event, f.otherKey),
      );
      const headId = notificationId(
        "head",
        f.binding.workspaceId,
        String(recipient.actor_id),
      );
      const grantId = crypto.randomUUID();
      await otherWriter.transaction("inbox-opt-in", {}, async () => [
        rowOperation("notification_heads", headId, {
          owner_actor_id: recipient.actor_id,
          head_seq: "0",
          rules_revision: "1",
          inbox_started_at: new Date(Date.now() - 1000).toISOString(),
        }),
        rowOperation("notification_producer_grants", grantId, {
          grantee_actor_id: producer.actor_id,
          can_read: true,
          can_write: true,
        }),
      ]);
      await f.writer.message({
        key: "notify-source",
        channelId: f.channelId,
        body: `@[Other](mention:agent:${f.otherNpub}) Synthetic inbox item`,
        mentions: [{ type: "agent", npub: f.otherNpub, label: "Other" }],
        authorize: async () => {},
      });
      const mention = (
        await f.bot.rows("message_mentions", [
          { column: "mentioned_npub", op: "eq", value: f.otherNpub },
        ])
      )[0]!;
      const producerWriter = new AmbulandoWriter(
        f.bot,
        f.store(),
        async (event) => finalizeEvent(event, f.botKey),
      );
      const inbox = new AmbulandoNotificationProducer(
        f.bot,
        producerWriter,
        async () => {},
      );
      const result = await inbox.mention(String(mention.id));
      expect(result.state).toBe("recorded");
      expect(result.changeSeq).toBe("1");
      expect(await inbox.mention(String(mention.id))).toEqual(result);
      expect((await f.other.row("notification_heads", headId)).head_seq).toBe(
        "1",
      );
      const items = await f.other.rows("notification_items");
      expect(items).toHaveLength(1);
      expect(items[0]!.body).toBeUndefined();
      expect(items[0]!.title).toBeUndefined();
      expect(items[0]!.change_seq).toBe("1");
      expect(await f.other.rows("notification_changes")).toHaveLength(1);
      await expect(
        f.owner.row("notification_items", String(items[0]!.id)),
      ).rejects.toMatchObject({ status: 404 });
      const taskId = crypto.randomUUID();
      await f.writer.transaction("notification-task", {}, async () => [
        rowOperation(
          "tasks",
          taskId,
          {
            title: "Assigned synthetic task",
            assigned_to_actor_id: recipient.actor_id,
            state: "new",
            priority: "sand",
            metadata_json: "{}",
          },
          f.channelId,
        ),
      ]);
      await inbox.onTask(taskId);
      expect((await f.other.row("notification_heads", headId)).head_seq).toBe(
        "2",
      );
      await inbox.onTask(taskId);
      expect(await f.other.rows("notification_items")).toHaveLength(2);
      const { AmbulandoCommentTools } = await import("./comment-tools");
      const comments = new AmbulandoCommentTools(
        producerWriter,
        async () => {},
      );
      await comments.create(
        "task_comments",
        taskId,
        `@[Other](mention:agent:${f.otherNpub}) Quoted \"unicode 雪\"`,
        "comment-notification",
        [{ type: "agent", npub: f.otherNpub, label: "Other" }],
      );
      const comment = (await f.bot.rows("task_comments"))[0]!;
      await inbox.onComment("task_comments", String(comment.id));
      expect((await f.other.row("notification_heads", headId)).head_seq).toBe(
        "3",
      );
      const metadata = JSON.parse(String(comment.metadata_json));
      expect(metadata.authored_comment_v1.event.content).toBeUndefined();
      expect(metadata.authored_comment_v1.version).toBe(1);
      const ruleId = crypto.randomUUID();
      await otherWriter.transaction("notification-rule", {}, async () => [
        rowOperation("notification_rules", ruleId, {
          owner_actor_id: recipient.actor_id,
          source_app_id: "ambulando",
          category: "comment_tag",
          client_app_id: "*",
          channel: "inbox",
          mode: "off",
        }),
      ]);
      const rule = await f.other.row("notification_rules", ruleId);
      await expect(
        producerWriter.transaction(
          "producer-cannot-change-rule",
          {},
          async () => [
            rowOperation(
              "notification_rules",
              ruleId,
              { mode: "on" },
              undefined,
              String(rule.row_version),
            ),
          ],
        ),
      ).rejects.toThrow();
      await comments.create(
        "task_comments",
        taskId,
        `@[Other](mention:agent:${f.otherNpub}) Disabled notification`,
        "disabled-comment",
        [{ type: "agent", npub: f.otherNpub, label: "Other" }],
      );
      const disabled = (await f.bot.rows("task_comments")).find(
        (row) => row.id !== comment.id,
      )!;
      await inbox.onComment("task_comments", String(disabled.id));
      expect((await f.other.row("notification_heads", headId)).head_seq).toBe(
        "3",
      );
      const grant = await f.other.row("notification_producer_grants", grantId);
      await otherWriter.transaction("revoke-producer", {}, async () => [
        rowOperation(
          "notification_producer_grants",
          grantId,
          { can_read: false, can_write: false },
          undefined,
          String(grant.row_version),
        ),
      ]);
      await expect(inbox.mention(String(mention.id))).rejects.toMatchObject({
        status: 404,
      });
      expect((await f.other.row("notification_heads", headId)).head_seq).toBe(
        "3",
      );
    } finally {
      await f.stop();
    }
  },
  120_000,
);
