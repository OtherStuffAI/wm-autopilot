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
(enabled && process.env.AMBULANDO_CORE_TEST_OBJECTS === "1" ? test : test.skip)(
  "actual private File provider publication, canonical Goal v1 and immutable version replay",
  async () => {
    const f = await coreTestFixture();
    try {
      const { finalizeEvent } = await import("nostr-tools");
      const { AppDataObjects } = await import("../app-data/objects");
      const { AmbulandoFileTools, GOAL_FILE_MIME } = await import(
        "./file-tools"
      );
      const { syntheticBrokerSigner } = await import("./broker-test-fixture");
      const signer = syntheticBrokerSigner(f.botKey, f.ownerNpub, {
        ...f.bot.binding,
      });
      const client = new (await import("../app-data/client")).AppDataClient(
        { ...f.bot.binding },
        signer,
        () => ({ ...f.bot.binding }),
        f.fetchImpl,
      );
      const store = f.store();
      const writer = new AmbulandoWriter(
        client,
        store,
        async (event) => (await signer.signNostrEvent(event)) as any,
      );
      const files = new AmbulandoFileTools(
        writer,
        new AppDataObjects(
          { ...client.binding },
          signer,
          () => client.guard(),
          f.fetchImpl,
        ),
        async () => {},
      );
      const goal = {
        schema: "ambulando.goal",
        schema_version: 1,
        name: "Synthetic goal",
        description: "Exercise canonical Goal File",
        status: "active",
        checkpoints: [],
        links: [],
        future_field: { retained: true },
      };
      const bytes = new TextEncoder().encode(JSON.stringify(goal));
      const saved = await files.save({
        key: "goal-create",
        channelId: f.channelId,
        name: "Goal.json",
        mime: GOAL_FILE_MIME,
        bytes,
        metadata: { goal: { schema_version: 1 } },
      });
      const head = (saved.results as any[]).find(
        (result) => result.table === "files",
      ).row;
      const original = await files.goal(head.id);
      expect(original.goal).toEqual(goal);
      expect(original.file.current_version_id).toBe(original.version.id);
      expect(
        await files.save({
          key: "goal-create",
          channelId: f.channelId,
          name: "Goal.json",
          mime: GOAL_FILE_MIME,
          bytes,
          metadata: { goal: { schema_version: 1 } },
        }),
      ).toMatchObject({ replayed: true });
      const next = { ...goal, name: "Updated synthetic goal" };
      await files.save({
        id: head.id,
        key: "goal-update",
        channelId: f.channelId,
        name: "Goal.json",
        mime: GOAL_FILE_MIME,
        bytes: new TextEncoder().encode(JSON.stringify(next)),
        metadata: { goal: { schema_version: 1 } },
        baseVersionId: String(original.version.id),
      });
      expect((await files.goal(head.id)).goal).toEqual(next);
      expect(
        JSON.parse(
          Buffer.from(
            (await files.read(head.id, String(original.version.id))).bytes,
          ).toString("utf8"),
        ),
      ).toEqual(goal);
      expect(await f.owner.rows("file_versions")).toHaveLength(2);
      const uploads = await client.rows("private_document_uploads");
      expect(uploads).toHaveLength(2);
      await expect(
        f.other.row("private_document_uploads", String(uploads[0]!.id)),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        files.save({
          id: head.id,
          key: "goal-stale",
          channelId: f.channelId,
          name: "Goal.json",
          mime: GOAL_FILE_MIME,
          bytes,
          metadata: { goal: { schema_version: 1 } },
          baseVersionId: String(original.version.id),
        }),
      ).rejects.toThrow("file_base_version_conflict");
    } finally {
      await f.stop();
    }
  },
  120_000,
);

(enabled && process.env.AMBULANDO_CORE_TEST_OBJECTS === "1" ? test : test.skip)(
  "actual fenced Doc save/replay and stale private recovery preserve source bytes",
  async () => {
    const f = await coreTestFixture();
    try {
      const { AppDataObjects } = await import("../app-data/objects");
      const { AmbulandoDocumentTools } = await import("./document-tools");
      const { syntheticBrokerSigner } = await import("./broker-test-fixture");
      const { AppDataClient } = await import("../app-data/client");
      const signer = syntheticBrokerSigner(f.botKey, f.ownerNpub, {
        ...f.bot.binding,
      });
      const client = new AppDataClient(
        { ...f.bot.binding },
        signer,
        () => ({ ...f.bot.binding }),
        f.fetchImpl,
      );
      const writer = new AmbulandoWriter(
        client,
        f.store(),
        async (event) => (await signer.signNostrEvent(event)) as any,
      );
      const documents = new AmbulandoDocumentTools(
        writer,
        new AppDataObjects(
          { ...client.binding },
          signer,
          () => client.guard(),
          f.fetchImpl,
        ),
        async () => {},
      );
      const editorSessionId = crypto.randomUUID();
      const input = {
        key: "doc-create",
        channelId: f.channelId,
        title: "Synthetic document",
        mime: "text/plain",
        bytes: new TextEncoder().encode("Original private document"),
        editorSessionId,
      };
      const saved = await documents.save(input);
      expect(saved.state).toBe("saved");
      const head = (saved.record.results as any[]).find(
        (result) => result.table === "docs" && result.row,
      ).row;
      expect(
        Buffer.from((await documents.read(head.id)).bytes).toString("utf8"),
      ).toBe("Original private document");
      expect((await documents.save(input)).record).toMatchObject({
        replayed: true,
      });
      const updated = await documents.save({
        ...input,
        id: head.id,
        key: "doc-update",
        bytes: new TextEncoder().encode("Updated current document"),
        base: { rowVersion: head.row_version, bodySha256: head.sha256_hex },
      });
      expect(updated.state).toBe("saved");
      const recovery = await documents.save({
        ...input,
        id: head.id,
        key: "doc-stale",
        bytes: new TextEncoder().encode("Private unsaved changes"),
        base: { rowVersion: head.row_version, bodySha256: head.sha256_hex },
      });
      expect(recovery.state).toBe("recovery");
      expect(
        Buffer.from((await documents.read(head.id)).bytes).toString("utf8"),
      ).toBe("Updated current document");
      const recoveries = await client.rows("doc_recovery_versions");
      expect(recoveries).toHaveLength(1);
      await expect(
        f.other.row("doc_recovery_versions", String(recoveries[0]!.id)),
      ).rejects.toMatchObject({ status: 404 });
      const stage = await client.row(
        "private_document_uploads",
        String(recoveries[0]!.private_upload_id),
      );
      const bytes = await new AppDataObjects(
        { ...client.binding },
        signer,
        () => client.guard(),
        f.fetchImpl,
      ).read(
        "private_document_uploads",
        String(stage.id),
        String(recoveries[0]!.storage_object_id),
        String(stage.sha256_hex),
        String(stage.size_bytes),
      );
      expect(Buffer.from(bytes).toString("utf8")).toBe(
        "Private unsaved changes",
      );
    } finally {
      await f.stop();
    }
  },
  120_000,
);
