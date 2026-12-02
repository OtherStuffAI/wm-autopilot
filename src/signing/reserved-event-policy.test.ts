import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { reservedEventError, reservedNip44PlaintextError } from "./reserved-event-policy";

const content = "@[Bot](mention:agent:npub1example) please summarise";
const bodySha = createHash("sha256").update(content).digest("hex");
const channelLevelTags = [
  ["protocol", "flightdeck_pg_message_instruction"],
  ["body_sha256", bodySha],
  ["workspace_id", "workspace-1"],
  ["channel_id", "channel-1"],
];

describe("kind 33358 Flight Deck instruction baseline", () => {
  test("accepts channel-level instructions without thread_id", () => {
    expect(reservedEventError(33_358, content, channelLevelTags)).toBeNull();
  });

  test("accepts a single thread_id", () => {
    expect(reservedEventError(33_358, content, [...channelLevelTags, ["thread_id", "thread-1"]])).toBeNull();
  });

  test("rejects repeated thread_id, wrong hash, and missing routing", () => {
    expect(reservedEventError(33_358, content, [...channelLevelTags, ["thread_id", "a"], ["thread_id", "b"]])).not.toBeNull();
    expect(reservedEventError(33_358, `${content}!`, channelLevelTags)).not.toBeNull();
    expect(reservedEventError(33_358, content, channelLevelTags.filter((tag) => tag[0] !== "channel_id"))).not.toBeNull();
  });
});

describe("generic NIP-44 plaintext reservation", () => {
  test("ordinary prose naming a reserved marker remains decryptable", () => {
    expect(reservedNip44PlaintextError("Please review the nstack-key-bag format notes")).toBeNull();
    expect(reservedNip44PlaintextError("nstack-keyring-state is described in the contract")).toBeNull();
  });

  test("structural key bags and escaped variants are refused", () => {
    expect(reservedNip44PlaintextError('["nstack-key-bag","1"]')).not.toBeNull();
    expect(reservedNip44PlaintextError('  [ "\\u006estack-key-bag" , "1" ]')).not.toBeNull();
    expect(reservedNip44PlaintextError('{"wrapped":{"key_entries":[]}}')).not.toBeNull();
    expect(reservedNip44PlaintextError('"[\\"nstack-keyring-state\\"]"')).not.toBeNull();
  });
});
