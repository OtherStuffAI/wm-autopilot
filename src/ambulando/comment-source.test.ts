import { test, expect } from "bun:test";
import {
  generateSecretKey,
  getPublicKey,
  nip19,
  finalizeEvent,
} from "nostr-tools";
import { verifyCommentSource } from "./comment-source";
import { sha256 } from "./message-source";
import { sourceFixture } from "./test-fixture";

test("detached comment proof binds current actual editor, exact source/version and maximum quoted Unicode without content duplication", () => {
  const f = sourceFixture(),
    key = generateSecretKey(),
    editor = crypto.randomUUID(),
    editorNpub = nip19.npubEncode(getPublicKey(key));
  const parent = {
    id: crypto.randomUUID(),
    workspace_id: f.binding.workspaceId,
    container_id: f.channel.id,
  };
  const body = '"雪"'.repeat(10923).slice(0, 32768),
    id = crypto.randomUUID();
  const event = finalizeEvent(
    {
      kind: 33358,
      created_at: 1,
      content: body,
      tags: [
        ["protocol", "flightdeck_pg_message_instruction"],
        ["purpose", "ambulando_comment_v1"],
        ["workspace_id", f.binding.workspaceId],
        ["app_npub", f.binding.appNpub],
        ["record_id", id],
        ["channel_id", f.channel.id],
        ["source_table", "task_comments"],
        ["parent_id", parent.id],
        ["source_row_version", "2"],
        ["body_sha256", sha256(body)],
      ],
    },
    key,
  );
  const { content, ...detached } = event;
  const metadata = {
    mentions: [],
    authored_comment_v1: { version: 1, event: detached },
  };
  const row = {
    id,
    workspace_id: f.binding.workspaceId,
    container_id: f.channel.id,
    task_id: parent.id,
    body,
    row_version: "2",
    created_by_actor_id: f.message.created_by_actor_id,
    updated_by_actor_id: editor,
    metadata_json: JSON.stringify(metadata),
  };
  const directory = [
    ...f.directory,
    { actor_id: editor, npub: editorNpub, kind: "human" },
  ];
  expect(
    verifyCommentSource(f.binding, "task_comments", row, parent, directory)
      .actorId,
  ).toBe(editor);
  expect(Buffer.byteLength(row.metadata_json)).toBeLessThan(32768);
  expect(() =>
    verifyCommentSource(
      f.binding,
      "task_comments",
      { ...row, updated_by_actor_id: row.created_by_actor_id },
      parent,
      directory,
    ),
  ).toThrow();
  expect(() =>
    verifyCommentSource(
      f.binding,
      "task_comments",
      { ...row, body: body + "x" },
      parent,
      directory,
    ),
  ).toThrow();
  expect(() =>
    verifyCommentSource(
      f.binding,
      "task_comments",
      { ...row, row_version: "3" },
      parent,
      directory,
    ),
  ).toThrow();
  expect(() =>
    verifyCommentSource(
      f.binding,
      "task_comments",
      {
        ...row,
        metadata_json: JSON.stringify({
          ...metadata,
          authored_comment_v1: { version: 1, event },
        }),
      },
      parent,
      directory,
    ),
  ).toThrow();
});
