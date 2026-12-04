import { finalizeEvent } from "nostr-tools";
import { rowOperation } from "./writer";
import { sha256 } from "./message-source";
import type { coreTestFixture } from "./core-test-fixture";

/** Synthetic native edit: all source, proof and mention mutations are committed by the actual original author. */
export async function editTestMessage(
  f: Awaited<ReturnType<typeof coreTestFixture>>,
  id: string,
  body: string,
) {
  const row = await f.owner.row("messages", id),
    version = (BigInt(String(row.row_version)) + 1n).toString();
  const old = JSON.parse(String(row.instruction_event_json));
  const event = finalizeEvent(
    {
      kind: 33358,
      created_at: Math.floor(Date.now() / 1000),
      content: body,
      tags: [
        ...old.tags.filter(
          (tag: string[]) => !["body_sha256", "revision"].includes(tag[0]!),
        ),
        ["body_sha256", sha256(body)],
        ["revision", version],
      ],
    },
    f.ownerKey,
  );
  const mentions = await f.owner.rows("message_mentions", [
    { column: "message_id", op: "eq", value: id },
  ]);
  const metadata = JSON.parse(String(row.metadata_json));
  await f.writer.transaction(
    `synthetic-edit:${id}:${version}`,
    {},
    async () => [
      rowOperation(
        "messages",
        id,
        {
          body,
          instruction_event_json: JSON.stringify(event),
          metadata_json: JSON.stringify(metadata),
        },
        undefined,
        String(row.row_version),
      ),
      ...mentions
        .filter((mention) => mention.deleted_at == null)
        .map((mention) => ({
          kind: "row_delete",
          table: "message_mentions",
          key: mention.id,
          expected_row_version: mention.row_version,
        })),
      ...metadata.mentions.map((mention: any) =>
        rowOperation(
          "message_mentions",
          crypto.randomUUID(),
          {
            message_id: id,
            mentioned_actor_id: mentions.find(
              (row) => row.mentioned_npub === mention.npub,
            )!.mentioned_actor_id,
            mentioned_npub: mention.npub,
            mention_kind: mention.type,
            label: mention.label,
            metadata_json: JSON.stringify({
              source_event_id: event.id,
              source_row_version: version,
              source_author_npub: f.ownerNpub,
              body_sha256: sha256(body),
            }),
          },
          String(row.container_id),
        ),
      ),
    ],
  );
}
