import { describe, expect, test } from "bun:test";
import { generateSecretKey, getPublicKey, nip19, verifyEvent } from "nostr-tools";
import { createFlightDeckPgChannelMessage } from "./tower-client";

describe("channel message conversation routing", () => {
  async function send(routing: { threadId?: string | null; createThread?: boolean }) {
    const secret = generateSecretKey();
    const requests: Array<Record<string, any>> = [];
    await createFlightDeckPgChannelMessage({
      backendBaseUrl: "https://tower.example", workspaceId: "workspace", channelId: "channel", appNpub: "npub1app",
      botIdentity: {
        botNpub: nip19.npubEncode(getPublicKey(secret)), botPubkeyHex: getPublicKey(secret), botSecret: secret,
        towerTransport: {
          prepare: async (url: string) => url,
          fetch: async (_url: string | URL, init: RequestInit) => {
            requests.push(JSON.parse(String(init.body)));
            return Response.json({ message: { id: "message" } });
          },
        },
      } as any,
      body: "A first message is a conversation", clientRequestId: "stable-operation", ...routing,
    });
    return requests[0]!;
  }

  for (const routing of [{}, { threadId: null }, { createThread: false }]) {
    test(`a channel-only publication creates a canonical thread: ${JSON.stringify(routing)}`, async () => {
      const request = await send(routing);
      expect(request.create_thread).toBe(true);
      expect(request.thread_id).toBeUndefined();
      expect(request.client_request_id).toBe("stable-operation");
      expect(verifyEvent(request.message_signature.nostr_event)).toBe(true);
    });
  }

  test("an explicit reply keeps its thread and signed routing", async () => {
    const request = await send({ threadId: "existing-thread" });
    expect(request.thread_id).toBe("existing-thread");
    expect(request.create_thread).toBeUndefined();
    expect(request.message_signature.nostr_event.tags).toContainEqual(["thread_id", "existing-thread"]);
    expect(verifyEvent(request.message_signature.nostr_event)).toBe(true);
  });
});
