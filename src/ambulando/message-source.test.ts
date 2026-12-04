import { expect, test } from "bun:test";
import { sourceFixture } from "./test-fixture";

test("accepts a current native signed source and exact enrolled structured recipient", () => {
  const f = sourceFixture();
  expect(f.verify().body).toBe(String(f.message.body));
});
test("refuses foreign mutation, stale version, invalid signature, wrong recipient and duplicate signed context", () => {
  const f = sourceFixture();
  for (const patch of [
    { updated_by_actor_id: f.mention.mentioned_actor_id },
    { mentioned_npub: f.directory[0]!.npub },
    {
      metadata_json: JSON.stringify({
        ...JSON.parse(String(f.mention.metadata_json)),
        source_row_version: "2",
      }),
    },
  ])
    expect(() => f.verify(f.message, { ...f.mention, ...patch })).toThrow();
  for (const patch of [
    { body: "tampered" },
    { updated_by_actor_id: f.mention.mentioned_actor_id },
    { row_version: "2" },
    { metadata_json: "{}" },
    { deleted_at: "2026-01-01" },
  ])
    expect(() => f.verify({ ...f.message, ...patch })).toThrow();
  const event = JSON.parse(String(f.message.instruction_event_json));
  event.tags.push(["thread_id", f.thread.id]);
  expect(() =>
    f.verify({ ...f.message, instruction_event_json: JSON.stringify(event) }),
  ).toThrow();
});
