import { describe, expect, test } from "bun:test";
import { WorkspaceE1FlightDeckTools, type WorkspaceE1ToolCallContext } from "./workspace-e1-tools";

describe("encrypted channel conversation routing", () => {
  async function send(threadId: string | null) {
    let signed: Record<string, any> = {};
    let posted: Record<string, any> = {};
    const tools = new WorkspaceE1FlightDeckTools({
      custody: {
        encryptAndSignWrite: async (input: Record<string, unknown>) => {
          signed = input;
          return { m_event: {}, container_b64url: "ciphertext", header: { revision_write_uuid: "revision" } };
        },
      } as any,
      adapter: {
        getWorkspaceEncryptionState: async () => ({ mode: "encrypted_active", generation: 1, active_epoch: 1, key_id: "key" }),
        postEncryptedMessage: async ({ body }: { body: Record<string, unknown> }) => {
          posted = body;
          return { message: { id: "message" } };
        },
      } as any,
    });
    const context: WorkspaceE1ToolCallContext = {
      sessionId: "session", workspaceId: "workspace", channelId: "channel", threadId,
      taskId: null, documentId: null, scopeId: null, botPubkeyHex: "bot",
      withBotSecretKey: async (operation) => operation(new Uint8Array(32)),
    };
    const response = await tools.handleAction("chat_reply", { body: "Encrypted conversation" }, context);
    expect(response.status).toBe(200);
    return { signed, posted };
  }

  test("a channel-only write signs root mode and requests a canonical thread", async () => {
    const { signed, posted } = await send(null);
    expect(signed.thread_mode).toBe("root");
    expect(signed.thread_uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(posted.create_thread).toBe(true);
    expect(posted.thread_id).toBeUndefined();
    expect(JSON.stringify(posted)).not.toContain("Encrypted conversation");
  });

  test("existing encrypted replies retain their signed thread", async () => {
    const { signed, posted } = await send("existing-thread");
    expect(signed.thread_mode).toBe("reply");
    expect(signed.thread_uuid).toBe("existing-thread");
    expect(posted.thread_id).toBe("existing-thread");
    expect(posted.create_thread).toBeUndefined();
  });
});
