import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AdapterStreamEvent } from "../agents/agent-adapter";
import type { SessionSnapshot } from "../agents/process-manager";
import type { SessionApiContext } from "../server/session-api-routes";
import { builtinPipelineFunctions } from "./functions";
import type { PipelineDefinitionRecord } from "./pipeline-loader";
import { acceptAgentCallback, runDeclarativePipeline } from "./pipeline-runner";
import { PipelineStore } from "./pipeline-store";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test.each([false, true])("accepted native turn failure closes its pipeline; callback already accepted=%s", async (callbackAccepted) => {
  const directory = mkdtempSync(join(tmpdir(), "pipeline-native-failure-"));
  directories.push(directory);
  const store = new PipelineStore(join(directory, "pipeline.sqlite"));
  let listener: ((event: AdapterStreamEvent) => void) | undefined;
  let createCount = 0;
  let sends = 0;
  let stops = 0;
  let archives = 0;
  const session = { id: "native-worker", agent: "codex", port: 49999, name: "native worker", status: "running",
    startedAt: new Date().toISOString(), workingDirectory: directory, command: [], logs: [],
    metadata: { agentTransport: "codex-sdk" } } as SessionSnapshot;
  const adapter = {
    fetchStatus: async () => "stable",
    getPromptReadiness: async () => ({ state: "ready", reason: "native-ready", retryAfterMs: 1, observedAt: Date.now() }),
    waitForReady: async () => {},
    deliversPromptsDirectly: () => true,
    subscribeToEvents(callback: typeof listener) { listener = callback; return () => { listener = undefined; }; },
    async sendMessage(content: string) {
      sends += 1;
      listener?.({ type: "message", message: { role: "user", content, createdAt: new Date().toISOString() } });
      // Submission has already resolved by the time the SDK rejects its stream.
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (callbackAccepted) {
        const url = new URL(content.match(/http:\/\/callback.local\/api\/pipelines\/runs\/[^\s']+/)![0]!);
        const [, , , , runId, , stepId] = url.pathname.split("/");
        await acceptAgentCallback({ store, runId: runId!, stepId: stepId!, token: url.searchParams.get("token"),
          payload: { runId, stepId, status: "ok", result: { saved: true } } });
      }
      throw new Error("SDK stream parse failed");
    },
    fetchMessages: async () => [],
    dispose: async () => {},
    getEventsUrl: () => null,
    interruptCurrentTurn: async () => false,
  } as unknown as AgentAdapter;
  const ctx = { manager: {
    createSession: async () => { createCount += 1; return session; },
    getSession: () => session,
    getAdapter: () => adapter,
    updateSessionMetadata: () => session,
    stopSession: async () => { stops += 1; return true; },
  }, agentHost: "localhost", buildAgentUrl: (host: string, port: number, path: string) => new URL(`http://${host}:${port}${path}`),
  messageStore: { recordSession() {}, listSessionMessages: () => [] }, syncSessionMessages: async () => {},
  scheduleSessionArchive() { archives += 1; }, isAgentType: (value: string) => value === "codex" } as unknown as SessionApiContext;
  const definition: PipelineDefinitionRecord = { id: "native-failure", slug: "native-failure", name: "native-failure",
    scope: "user", ownerAlias: "alpha-beta-gamma", path: join(directory, "native-failure.json"),
    spec: { name: "native-failure", steps: [{ name: "agent", type: "agent", prompt: "Do work.", timeoutMs: 1200 }] } };
  const run = await runDeclarativePipeline({ store, sessionApiContext: ctx, definition, registry: builtinPipelineFunctions,
    input: {}, ownerNpub: "npub-test", ownerAlias: "alpha-beta-gamma", callbackOrigin: "http://callback.local" });
  expect(run.status).toBe(callbackAccepted ? "ok" : "error");
  if (!callbackAccepted) expect(run.error).toContain("SDK stream parse failed");
  const step = store.listSteps(run.id)[0]!;
  expect(step.status).toBe(callbackAccepted ? "ok" : "error");
  if (callbackAccepted) expect(step.output).toEqual({ saved: true });
  expect(createCount).toBe(1);
  expect(sends).toBe(1);
  expect(stops).toBe(1);
  expect(archives).toBe(1);
});
