import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

(process.env.WINGMAN_ISOLATED_RUNTIME_TESTS === "1" ? test : test.skip)(
  "verified app work uses actual durable dispatch+prompt queue with exact owned profile context",
  async () => {
    const { SessionDispatchService } = await import(
      "../session-dispatch/session-dispatch-service"
    );
    const { SessionDispatchStore } = await import(
      "../session-dispatch/session-dispatch-store"
    );
    const { PromptQueueStore } = await import("../storage/prompt-queue-store");
    const root = mkdtempSync(join(tmpdir(), "app-dispatch-"));
    try {
      const store = new SessionDispatchStore(join(root, "dispatch.sqlite"));
      const queue = new PromptQueueStore(join(root, "queue.sqlite"));
      const created: any[] = [];
      const sessions = new Map<string, any>();
      let executed = 0;
      const manager = {
        getSession: (id: string) => sessions.get(id),
        getAdapter: () => null,
        createSession: async (...args: any[]) => {
          created.push(args);
          const session = {
            id: "simulated-process",
            npub: args[5],
            metadata: args[6],
            status: "running",
          };
          sessions.set(session.id, session);
          return session;
        },
      };
      const service = new SessionDispatchService(
        store,
        manager as any,
        queue,
        async () => {
          executed++;
        },
      );
      const record = await service.createForApp(
        {
          agent: "codex",
          directory: root,
          prompt: "Verified source body",
          reportingContext: { sourceEventId: "event" },
        },
        async () => ({
          ownerNpub: "synthetic-owner",
          metadata: {
            agentChatAgentId: "profile",
            agentChatBotNpub: "synthetic-bot",
            flightdeckWorkspaceId: "workspace",
          },
        }),
      );
      expect(created).toHaveLength(1);
      expect(executed).toBe(1);
      expect(created[0][5]).toBe("synthetic-owner");
      expect(created[0][6]).toMatchObject({
        agentChatAgentId: "profile",
        agentChatBotNpub: "synthetic-bot",
      });
      expect(store.get(record.dispatchId)?.workerSessionId).toBe(
        "simulated-process",
      );
      expect(queue.getSessionQueue("simulated-process")[0]?.content).toBe(
        "Verified source body",
      );
      await expect(
        service.createForApp({ agent: "codex", prompt: "Bad" }, async () => ({
          ownerNpub: "synthetic-owner",
          metadata: {},
        })),
      ).rejects.toThrow("approved owned profile");
      expect(created).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
