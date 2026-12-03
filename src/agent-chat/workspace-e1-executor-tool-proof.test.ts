import { describe, expect, test } from "bun:test";
import { E1ExecutorRegistry } from "./workspace-e1-executor";

const snapshot = (id: string) => ({ id, metadata: {} }) as any;
const status = (sessionId: string) => ({ sessionId, workspaceId: "ws", instructionWorkspaceRecord: "rec", state: "running" as const, startedAt: "t" });

describe("E1ExecutorRegistry required-tool proof", () => {
  test("only a 2xx result for the same registered session and action counts", () => {
    const registry = new E1ExecutorRegistry();
    registry.register(snapshot("a"), status("a"));
    registry.register(snapshot("b"), status("b"));
    registry.recordToolResult("a", "thread_read", 422);
    registry.recordToolResult("a", "thread_read", 500);
    expect(registry.hasSucceededToolCall("a", "thread_read")).toBe(false);
    registry.recordToolResult("b", "thread_read", 200);
    expect(registry.hasSucceededToolCall("a", "thread_read")).toBe(false);
    expect(registry.hasSucceededToolCall("b", "thread_read")).toBe(true);
    expect(registry.hasSucceededToolCall("b", "other_action")).toBe(false);
  });

  test("results for unregistered sessions are dropped and unregister clears the proof", () => {
    const registry = new E1ExecutorRegistry();
    registry.recordToolResult("ghost", "thread_read", 200);
    registry.register(snapshot("ghost"), status("ghost"));
    expect(registry.hasSucceededToolCall("ghost", "thread_read")).toBe(false);
    registry.recordToolResult("ghost", "thread_read", 200);
    registry.unregister("ghost");
    registry.register(snapshot("ghost"), status("ghost"));
    expect(registry.hasSucceededToolCall("ghost", "thread_read")).toBe(false);
  });
});
