import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter } from "../agents/agent-adapter";
import type { SessionSnapshot } from "../agents/process-manager";
import type { SessionApiContext } from "../server/session-api-routes";
import type { DeclarativeStep } from "./declarative";
import { builtinPipelineFunctions } from "./functions";
import type { PipelineDefinitionRecord } from "./pipeline-loader";
import {
  acceptAgentCallback,
  resumeDeclarativePipeline,
  resumeErroredDeclarativePipeline,
  runDeclarativePipeline,
} from "./pipeline-runner";
import { runParallelStep } from "./parallel-runner";
import { assertRuntimeViewer } from "./pipeline-viewer-runtime-test-support";
import { PipelineStore } from "./pipeline-store";

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "wingmen-pipeline-test-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.PIPELINE_PARALLEL_POLL_MS;
  delete process.env.PIPELINE_PARALLEL_AGENT_START_RETRY_BACKOFF_MS;
  delete process.env.PIPELINE_AGENT_INPUT_MAX_BYTES;
  delete process.env.PIPELINE_AGENT_CALLBACK_TIMEOUT_RETRIES;
  delete process.env.PIPELINE_AGENT_STEP_MAX_ATTEMPTS;
  delete process.env.PIPELINE_CLASSIFIER_OPENROUTER_API_KEY;
  globalThis.fetch = nativeFetch;
});

const makeStore = () => new PipelineStore(join(tempDir, "pipelines.sqlite"));
const nativeFetch = globalThis.fetch;

function classifierDefinition(
  classifier: Omit<Extract<DeclarativeStep, { type: "classifier" }>, "name" | "type" | "input" | "assign">,
  followingSteps: DeclarativeStep[] = [],
): PipelineDefinitionRecord {
  return {
    id: "decisions-classifier-test",
    slug: "decisions-classifier-test",
    name: "decisions-classifier-test",
    scope: "user",
    ownerAlias: "alpha-beta-gamma",
    path: join(tempDir, "decisions-classifier-test.json"),
    spec: {
      name: "decisions-classifier-test",
      steps: [
        {
          name: "judge",
          type: "classifier",
          provider: "openrouter",
          prompt: "Judge the supplied state.",
          input: { pick: { item: "$.item", monitoringPurpose: "$.monitoringPurpose" } },
          assign: "$.decision",
          ...classifier,
        },
        ...followingSteps,
      ],
    },
  };
}

describe("runDeclarativePipeline", () => {
  test("runs object-in object-out code steps and records each step", async () => {
    const store = makeStore();
    const definition: PipelineDefinitionRecord = {
      id: "test",
      slug: "test",
      name: "test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "test.json"),
      spec: {
        name: "test",
        input: { text: "  Build declarative JSON pipelines  " },
        steps: [
          {
            name: "normalise",
            type: "code",
            function: "text.normalise",
            input: { pick: { text: "$.text" } },
            assign: "$.normalised",
          },
          {
            name: "features",
            type: "code",
            function: "text.features",
            input: { pick: { text: "$.normalised.text", words: "$.normalised.words" } },
            assign: "$.features",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: builtinPipelineFunctions,
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(run.status).toBe("ok");
    expect(run.result?.features).toMatchObject({ mentionsJson: true, mentionsPipeline: true });
    expect(store.listSteps(run.id).map((step) => step.status)).toEqual(["ok", "ok"]);
    expect(store.listSteps(run.id)[0]?.metadata).toMatchObject({
      type: "code",
      input: { pick: { text: "$.text" } },
      assign: "$.normalised",
      executor: { kind: "function", function: "text.normalise" },
    });
  });

  test("resumes an errored historical run from the failed top-level step", async () => {
    const store = makeStore();
    const definition: PipelineDefinitionRecord = {
      id: "manual-resume-test",
      slug: "manual-resume-test",
      name: "manual-resume-test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "manual-resume-test.json"),
      spec: {
        name: "manual-resume-test",
        input: { value: 1 },
        steps: [
          {
            name: "first",
            type: "code",
            function: "test.first",
            assign: "$.first",
          },
          {
            name: "flaky",
            type: "code",
            function: "test.flaky",
            assign: "$.flaky",
          },
          {
            name: "final",
            type: "code",
            function: "test.final",
            assign: "$.final",
          },
        ],
      },
    };
    let shouldFail = true;

    const failedRun = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: {
        async "test.first"() {
          return { value: "done" };
        },
        async "test.flaky"() {
          if (shouldFail) throw new Error("temporary failure");
          return { value: "recovered" };
        },
        async "test.final"() {
          return { value: "complete" };
        },
      },
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(failedRun.status).toBe("error");
    expect(failedRun.cursorIndex).toBe(1);
    expect(store.listSteps(failedRun.id).map((step) => [step.name, step.status])).toEqual([
      ["first", "ok"],
      ["flaky", "error"],
    ]);

    shouldFail = false;
    const resumedRun = await resumeErroredDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: {
        async "test.first"() {
          throw new Error("first step should not run again");
        },
        async "test.flaky"() {
          return { value: "recovered" };
        },
        async "test.final"() {
          return { value: "complete" };
        },
      },
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    }, failedRun.id);

    expect(resumedRun?.status).toBe("ok");
    expect(resumedRun?.result?.first).toEqual({ value: "done" });
    expect(resumedRun?.result?.flaky).toEqual({ value: "recovered" });
    expect(resumedRun?.result?.final).toEqual({ value: "complete" });
    await assertRuntimeViewer("error-resume", store, failedRun.id);
    expect(store.listSteps(failedRun.id).map((step) => [step.name, step.status])).toEqual([
      ["first", "ok"],
      ["flaky", "error"],
      ["flaky", "ok"],
      ["final", "ok"],
    ]);
  });

  test("can split paragraphs, parse a paragraph analysis, and finalise the result", async () => {
    const store = makeStore();
    const definition: PipelineDefinitionRecord = {
      id: "paragraph-test",
      slug: "paragraph-test",
      name: "paragraph-test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "paragraph-test.json"),
      spec: {
        name: "paragraph-test",
        input: {
          targetParagraphNumber: 2,
          text: [
            "First paragraph introduces the subject.",
            "Second paragraph contains the decision point that needs agent analysis.",
            "Third paragraph gives the surrounding context.",
          ].join("\n\n"),
        },
        steps: [
          {
            name: "split",
            type: "code",
            function: "text.paragraphs",
            input: { pick: { text: "$.text", targetParagraphNumber: "$.targetParagraphNumber" } },
            assign: "$.document",
          },
          {
            name: "fake-agent-output",
            type: "code",
            function: "test.fakeParagraphAnalysis",
            assign: "$.agentRaw",
          },
          {
            name: "parse",
            type: "code",
            function: "agent.parseParagraphAnalysis",
            input: { pick: { raw: "$.agentRaw", paragraph: "$.document.selectedParagraph" } },
            assign: "$.analysis",
          },
          {
            name: "finalise",
            type: "code",
            function: "object.finaliseParagraphAnalysis",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: {
        ...builtinPipelineFunctions,
        async "test.fakeParagraphAnalysis"() {
          return {
            summary: "The paragraph asks for a decision point to be analysed.",
            sentiment: "neutral",
            keyPoints: ["decision point", "agent analysis"],
            actionRequired: true,
            confidence: 0.9,
          };
        },
      },
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(run.status).toBe("ok");
    expect(run.result?.selectedParagraph).toMatchObject({ number: 2 });
    expect(run.result?.analysis).toMatchObject({
      paragraphNumber: 2,
      actionRequired: true,
      keyPoints: ["decision point", "agent analysis"],
    });
  });

  test("runs classifier steps through OpenRouter JSON completion without launching an agent", async () => {
    const store = makeStore();
    const calls: Array<{ body: unknown; authorization: string | null }> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        body: JSON.parse(String(init?.body ?? "{}")),
        authorization: headers.get("authorization"),
      });
      return new Response(JSON.stringify({
        choices: [
          { message: { content: JSON.stringify({ intent: "answer_now", dispatchTask: false }) } },
        ],
      }), { status: 200 });
    }) as typeof fetch;

    const definition: PipelineDefinitionRecord = {
      id: "classifier-test",
      slug: "classifier-test",
      name: "classifier-test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "classifier-test.json"),
      spec: {
        name: "classifier-test",
        input: { text: "hello" },
        steps: [
          {
            name: "classify",
            type: "classifier",
            provider: "openrouter",
            model: "openai/gpt-oss-120b:nitro",
            prompt: "Classify the input.",
            input: { pick: { text: "$.text" } },
            assign: "$.decision",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {
        userSettingsStore: {
          getAll: () => ({ speech_api_key: "stored-speech-openrouter-key" }),
        },
      } as never,
      definition,
      registry: builtinPipelineFunctions,
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(run.status).toBe("ok");
    expect(run.result?.decision).toEqual({ intent: "answer_now", dispatchTask: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.authorization).toBe("Bearer stored-speech-openrouter-key");
    const requestRef = store.evidence.list(run.id).find(ref => ref.kind === "executor_request")!;
    expect(store.evidence.get(run.id, requestRef.id)!.value).toEqual(calls[0]!.body);
    expect(JSON.stringify(store.evidence.get(run.id, requestRef.id))).not.toContain("stored-speech-openrouter-key");
    const step = store.listSteps(run.id)[0]!;
    expect(step.kind).toBe("classifier");
    expect(step.wingmanSessionId).toBeNull();
    expect(step.metadata).toMatchObject({
      executor: {
        kind: "classifier",
        provider: "openrouter",
        model: "openai/gpt-oss-120b:nitro",
      },
    });
  });

  test("retries classifier steps up to the configured limit before accepting valid JSON", async () => {
    const store = makeStore();
    process.env.PIPELINE_CLASSIFIER_OPENROUTER_API_KEY = "test-key";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      const content = calls < 3
        ? "not json"
        : JSON.stringify({ recommendedPipelineId: "do-and-review", confidence: 0.9 });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    }) as typeof fetch;

    const definition: PipelineDefinitionRecord = {
      id: "classifier-retry-test",
      slug: "classifier-retry-test",
      name: "classifier-retry-test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "classifier-retry-test.json"),
      spec: {
        name: "classifier-retry-test",
        input: { text: "build it" },
        steps: [
          {
            name: "classify",
            type: "classifier",
            provider: "openrouter",
            model: "openai/gpt-oss-120b:nitro",
            prompt: "Choose a pipeline.",
            retries: 3,
            input: { pick: { text: "$.text" } },
            assign: "$.selection",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: builtinPipelineFunctions,
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(run.status).toBe("ok");
    expect(calls).toBe(3);
    await assertRuntimeViewer("classifier-retries", store, run.id);
    const refs = store.evidence.list(run.id);
    expect(refs.filter(ref => ref.kind === "executor_request").map(ref => ref.attempt)).toEqual([1, 2, 3]);
    expect(refs.filter(ref => ref.kind === "returned_output").at(-1)!.attempt).toBe(3);
    expect(refs.filter(ref => ref.kind === "state_write").at(-1)!.attempt).toBe(3);
    expect(run.result?.selection).toEqual({ recommendedPipelineId: "do-and-review", confidence: 0.9 });
  });

  test("runs OpenRouter decisions classifiers and preserves typed probabilities and usage", async () => {
    const store = makeStore();
    process.env.PIPELINE_CLASSIFIER_OPENROUTER_API_KEY = "test-key";
    let requestBody: Record<string, unknown> = {};
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://openrouter.ai/api/alpha/decisions");
      requestBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({
        id: "gen-dec-test",
        model: "typesafe/jev-1.13-20260917",
        provider: "TypeSafe",
        answers: {
          relevant: { type: "noul", noul: 0.93 },
          priority: {
            type: "score",
            score: 1.8,
            probabilities: { "0": 0.01, "1": 0.18, "2": 0.81 },
            confidence: 0.72,
          },
        },
        usage: { input_tokens: 123, output_tokens: 20, cost: 0.000005166 },
      }), { status: 200 });
    }) as typeof fetch;

    const definition = classifierDefinition({
      mode: "decisions",
      model: "~typesafe/jev-latest",
      prompt: "Treat monitoringPurpose as policy context.",
      questions: {
        relevant: {
          type: "noul",
          instructions: "Is `item` relevant to `monitoringPurpose`?",
          criteria: { true: "Directly relevant", false: "Unrelated" },
        },
        priority: {
          type: "score",
          instructions: "How important is `item`?",
          criteria: ["No priority", "Routine", "High priority"],
        },
      },
    });
    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: builtinPipelineFunctions,
      input: { item: { id: "item-1", title: "Rules update" }, monitoringPurpose: "WH40K" },
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(requestBody).toMatchObject({
      model: "~typesafe/jev-latest",
      state: {
        instructionContext: "Treat monitoringPurpose as policy context.",
        item: { id: "item-1", title: "Rules update" },
        monitoringPurpose: "WH40K",
      },
    });
    expect(run.status).toBe("ok");
    expect(run.result?.decision).toMatchObject({
      shadowStatus: "ok",
      authoritative: false,
      advisoryOnly: true,
      requestedModel: "~typesafe/jev-latest",
      model: "typesafe/jev-1.13-20260917",
      provider: "TypeSafe",
      requestId: "gen-dec-test",
      usage: { input_tokens: 123, output_tokens: 20, cost: 0.000005166 },
      answers: { relevant: { type: "noul", noul: 0.93 } },
      raw: { id: "gen-dec-test" },
      error: null,
    });
  });

  test.each([
    ["malformed", () => new Response("not-json", { status: 200 }), "JSON Parse error"],
    ["provider", () => new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503 }), "failed (503)"],
    ["schema", () => new Response(JSON.stringify({ model: "typesafe/jev", answers: [], usage: {} }), { status: 200 }), "answers must be a JSON object"],
    ["timeout", () => { throw new DOMException("aborted", "AbortError"); }, "timed out"],
  ])("records %s decisions failures without gating later steps", async (_label, responseFactory, expectedError) => {
    const store = makeStore();
    process.env.PIPELINE_CLASSIFIER_OPENROUTER_API_KEY = "test-key";
    globalThis.fetch = (async () => responseFactory()) as typeof fetch;
    const definition = classifierDefinition({
      mode: "decisions",
      failurePolicy: "record_error",
      retries: 1,
      questions: {
        relevant: { type: "noul", instructions: "Is it relevant?" },
      },
    }, [{
      name: "business-workflow-continues",
      type: "code",
      function: "test.businessOutcome",
      assign: "$.businessOutcome",
    }]);
    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: { ...builtinPipelineFunctions, "test.businessOutcome": async () => ({ unchanged: true }) },
      input: { item: { id: "item-1" } },
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(run.status).toBe("ok");
    expect(run.result?.decision).toMatchObject({
      shadowStatus: "error",
      authoritative: false,
      advisoryOnly: true,
      answers: {},
      raw: null,
    });
    const decision = run.result?.decision as Record<string, unknown> | undefined;
    expect(String(decision?.error)).toContain(expectedError);
    expect(run.result?.businessOutcome).toEqual({ unchanged: true });
  });

  test("runs a flat loop-control step for a bounded number of iterations", async () => {
    const store = makeStore();
    const definition: PipelineDefinitionRecord = {
      id: "loop-test",
      slug: "loop-test",
      name: "loop-test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "loop-test.json"),
      spec: {
        name: "loop-test",
        input: {
          count: 3,
          reviewLoop: { iteration: 1, index: 0, completed: 0, total: 3, done: false },
        },
        steps: [
          {
            id: "fake-critic",
            name: "fake-critic",
            type: "code",
            function: "test.fakeCritic",
            input: { pick: { loop: "$.reviewLoop" } },
            assign: "$.iteration.critic",
          },
          {
            id: "fake-response",
            name: "fake-response",
            type: "code",
            function: "test.fakeResponse",
            input: { pick: { loop: "$.reviewLoop", critic: "$.iteration.critic" } },
            assign: "$.iteration.response",
          },
          {
            id: "loop-to-critic",
            name: "loop-to-critic",
            type: "loop",
            target: "fake-critic",
            iterations: "$.count",
            counter: "$.reviewLoop",
            history: "$.reviewHistory",
            capture: {
              critic: "$.iteration.critic",
              response: "$.iteration.response",
            },
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: {
        ...builtinPipelineFunctions,
        async "test.fakeCritic"(input) {
          const loop = input.loop as { iteration?: number };
          return { summary: `critic iteration ${loop.iteration}` };
        },
        async "test.fakeResponse"(input) {
          const loop = input.loop as { iteration?: number };
          return { summary: `response iteration ${loop.iteration}` };
        },
      },
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(run.status).toBe("ok");
    expect((run.result?.reviewHistory as { items?: unknown[] })?.items).toHaveLength(3);
    expect(store.listSteps(run.id).map((step) => step.kind)).toEqual([
      "code",
      "code",
      "loop",
      "code",
      "code",
      "loop",
      "code",
      "code",
      "loop",
    ]);
    expect(run.result?.reviewLoop).toMatchObject({ completed: 3, done: true });
    await assertRuntimeViewer("loop-repetition", store, run.id);
  });

  test("fails clearly before launching an agent when selected input is too large", async () => {
    process.env.PIPELINE_AGENT_INPUT_MAX_BYTES = "120";
    const store = makeStore();
    const definition: PipelineDefinitionRecord = {
      id: "agent-size-guard",
      slug: "agent-size-guard",
      name: "agent-size-guard",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "agent-size-guard.json"),
      spec: {
        name: "agent-size-guard",
        input: {
          records: Array.from({ length: 20 }, (_, index) => ({
            name: `Company ${index}`,
            summary: "This record should be compacted before reaching an agent step.",
          })),
        },
        steps: [
          {
            name: "oversized-agent",
            type: "agent",
            prompt: "Summarise the selected records.",
            input: { pick: { records: "$.records" } },
            assign: "$.agentResult",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: builtinPipelineFunctions,
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(run.status).toBe("error");
    expect(run.error).toContain("Agent step input is");
    expect(run.error).toContain("Compact step input or pass artifact references");
    const [step] = store.listSteps(run.id);
    expect(step?.status).toBe("error");
    expect(step?.wingmanSessionId).toBeNull();
  });

  test("binds routed profiles and leaves unbound sessions to the configured default", async () => {
    process.env.PIPELINE_AGENT_STEP_MAX_ATTEMPTS = "1";
    const capturedMetadata: Array<Record<string, unknown>> = [];
    const capturedAgents: string[] = [];
    const capturedModels: Array<string | null | undefined> = [];
    const sessionApiContext = {
      manager: {
        async createSession(...args: unknown[]) {
          capturedAgents.push(args[0] as string);
          capturedMetadata.push(args[6] as Record<string, unknown>);
          capturedModels.push(args[7] as string | null | undefined);
          throw new Error("captured test launch");
        },
      },
      isAgentType(value: string) {
        return value === "codex" || value === "goose";
      },
    } as unknown as SessionApiContext;

    const run = async (id: string, pipelineInput: Record<string, unknown>, initiatingAgent?: { profileId?: string; botNpub: string }) => {
      const definition: PipelineDefinitionRecord = {
        id,
        slug: id,
        name: id,
        scope: "user",
        ownerAlias: "alpha-beta-gamma",
        path: join(tempDir, `${id}.json`),
        spec: {
          name: id,
          input: pipelineInput,
          steps: [{ name: "agent", type: "agent", agent: "$.agent.defaultAgent", prompt: "Return JSON." }],
        },
      };
      return await runDeclarativePipeline({
        store: new PipelineStore(join(tempDir, `${id}.sqlite`)),
        sessionApiContext,
        definition,
        registry: builtinPipelineFunctions,
        input: pipelineInput,
        ownerNpub: "npub-owner",
        ownerAlias: "alpha-beta-gamma",
        callbackOrigin: "http://callback.local",
        initiatingAgentProfileId: initiatingAgent?.profileId,
        initiatingAgentNpub: initiatingAgent?.botNpub,
      });
    };

    const routed = await run("routed-profile", {
      agent: {
        profileId: "brick",
        agentId: "brick",
        botNpub: "npub1brick",
        defaultAgent: "goose",
        model: "brick-model",
      },
    }, { profileId: "piper", botNpub: "npub1piper" });
    const unbound = await run("default-profile", {
      agent: { agentId: "legacy-descriptive-agent", workingDirectory: "/tmp/legacy" },
    });

    expect(routed.status).toBe("error");
    expect(unbound.status).toBe("error");
    expect(capturedMetadata[0]).toMatchObject({
      role: "pipeline-step",
      nextAction: "reflect",
      agentProfileId: "piper",
      agentChatBotNpub: "npub1piper",
    });
    expect(capturedMetadata[1]?.agentProfileId).toBeUndefined();
    expect(capturedMetadata[1]?.agentChatBotNpub).toBeUndefined();
    expect(capturedAgents).toEqual(["goose", "codex"]);
    expect(capturedModels).toEqual(["brick-model", undefined]);
    await run("scheduled-signer", {
      agent: { profileId: "stale-input-profile", defaultAgent: "codex" },
    }, { profileId: "rick", botNpub: "npub-rick" });
    expect(capturedMetadata[2]).toMatchObject({ agentProfileId: "rick", agentChatBotNpub: "npub-rick" });
    await run("scheduled-exact-npub", { agent: { profileId: "stale-input-profile" } }, { botNpub: "npub-rick" });
    expect(capturedMetadata[3]?.agentChatBotNpub).toBe("npub-rick");
    expect(capturedMetadata[3]?.agentProfileId).toBeUndefined();

  });

  test("delivers agent steps through the session adapter when the active transport is native", async () => {
    const store = makeStore();
    const sessionId = "native-codex-session";
    const session = {
      id: sessionId,
      agent: "codex",
      port: 49999,
      name: "Pipeline native agent",
      status: "running",
      startedAt: new Date().toISOString(),
      workingDirectory: tempDir,
      command: [],
      logs: [],
      metadata: {},
    } as SessionSnapshot;
    let adapterSendCount = 0;
    const adapter: AgentAdapter = {
      async fetchStatus() {
        return "stable";
      },
      async getPromptReadiness() {
        return { state: "ready", reason: "test-native-ready", retryAfterMs: 1, observedAt: Date.now() };
      },
      async sendMessage(content) {
        adapterSendCount += 1;
        const urlMatch = content.match(/http:\/\/callback\.local\/api\/pipelines\/runs\/[^\s']+/);
        expect(urlMatch).not.toBeNull();
        const callbackUrl = new URL(urlMatch![0]);
        const segments = callbackUrl.pathname.split("/");
        const runId = decodeURIComponent(segments[4] ?? "");
        const stepId = decodeURIComponent(segments[6] ?? "");
        const token = callbackUrl.searchParams.get("token") ?? "";
        await acceptAgentCallback({
          store,
          runId,
          stepId,
          token,
          payload: {
            runId,
            stepId,
            status: "ok",
            result: { answer: "native adapter delivered" },
          },
        });
      },
      deliversPromptsDirectly() {
        return true;
      },
      async fetchMessages() {
        return [];
      },
      async interruptCurrentTurn() {
        return false;
      },
      getEventsUrl() {
        return null;
      },
      async waitForReady() {},
      async dispose() {},
    };
    const sessionApiContext = {
      manager: {
        async createSession() {
          return session;
        },
        getSession(id: string) {
          return id === sessionId ? session : null;
        },
        getAdapter(id: string) {
          return id === sessionId ? adapter : null;
        },
        async stopSession() {
          return true;
        },
      },
      agentHost: "localhost",
      buildAgentUrl(host: string, port: number, path: string) {
        return new URL(`http://${host}:${port}${path}`);
      },
      messageStore: {
        recordSession() {},
        listSessionMessages: () => [{ role: "user", content: "Current prompt" }, { role: "agent", content: "Complete final answer" }],
      },
      async syncSessionMessages() {},
      scheduleSessionArchive() {},
      isAgentType(value: string) {
        return value === "codex";
      },
    } as unknown as SessionApiContext;
    const definition: PipelineDefinitionRecord = {
      id: "native-agent-test",
      slug: "native-agent-test",
      name: "native-agent-test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "native-agent-test.json"),
      spec: {
        name: "native-agent-test",
        input: { topic: "transport" },
        steps: [
          {
            name: "agent",
            type: "agent",
            prompt: "Return a transport result.",
            assign: "$.agentRaw",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext,
      definition,
      registry: builtinPipelineFunctions,
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://callback.local",
    });

    expect(run.status).toBe("ok");
    expect(run.result?.agentRaw).toEqual({ answer: "native adapter delivered", finalResponse: "Complete final answer" });
    const requestRef = store.evidence.list(run.id).find(ref => ref.kind === "executor_request")!;
    expect(requestRef.scope).toBe("agent_invocation_prompt_persistent_session_not_full_conversation");
    const archivedRequest = store.evidence.get(run.id, requestRef.id)!.value as { prompt: string };
    expect(archivedRequest.prompt).toContain("Step instruction:");
    expect(archivedRequest.prompt).toContain("[REDACTED]");
    expect(archivedRequest.prompt).not.toContain(store.listSteps(run.id)[0]!.callbackToken!);
    expect(adapterSendCount).toBe(1);
    expect(store.listSteps(run.id)[0]?.wingmanSessionId).toBe(sessionId);
  });

  test.each(["timeout", "stopped"])("does not replay a delivered agent step after %s", async (outcome) => {
    process.env.PIPELINE_AGENT_CALLBACK_TIMEOUT_RETRIES = "1";
    const store = makeStore();
    let createCount = 0;
    let adapterSendCount = 0;
    const sessions = new Map<string, SessionSnapshot>();
    const adapter: AgentAdapter = {
      async fetchStatus() {
        return "stable";
      },
      async getPromptReadiness() {
        return { state: "ready", reason: "test-native-ready", retryAfterMs: 1, observedAt: Date.now() };
      },
      async sendMessage(content) {
        adapterSendCount += 1;
        if (adapterSendCount === 1) return;
        const urlMatch = content.match(/http:\/\/callback\.local\/api\/pipelines\/runs\/[^\s']+/);
        expect(urlMatch).not.toBeNull();
        const callbackUrl = new URL(urlMatch![0]);
        const segments = callbackUrl.pathname.split("/");
        const runId = decodeURIComponent(segments[4] ?? "");
        const stepId = decodeURIComponent(segments[6] ?? "");
        const token = callbackUrl.searchParams.get("token") ?? "";
        await acceptAgentCallback({
          store,
          runId,
          stepId,
          token,
          payload: {
            runId,
            stepId,
            status: "ok",
            result: { answer: "retry delivered" },
          },
        });
      },
      deliversPromptsDirectly() {
        return true;
      },
      async fetchMessages() {
        return [];
      },
      async interruptCurrentTurn() {
        return false;
      },
      getEventsUrl() {
        return null;
      },
      async waitForReady() {},
      async dispose() {},
    };
    const sessionApiContext = {
      manager: {
        async createSession() {
          createCount += 1;
          const session = {
            id: `retry-codex-session-${createCount}`,
            agent: "codex",
            port: 49999 + createCount,
            name: "Pipeline retry agent",
            status: "running",
            startedAt: new Date().toISOString(),
            workingDirectory: tempDir,
            command: [],
            logs: [],
            metadata: {},
          } as SessionSnapshot;
          sessions.set(session.id, session);
          return session;
        },
        getSession(id: string) {
          const session = sessions.get(id);
          return session && outcome === "stopped" && adapterSendCount > 0 ? { ...session, status: "stopped" } : session ?? null;
        },
        getAdapter(id: string) {
          return sessions.has(id) ? adapter : null;
        },
        async stopSession() {
          return true;
        },
      },
      agentHost: "localhost",
      buildAgentUrl(host: string, port: number, path: string) {
        return new URL(`http://${host}:${port}${path}`);
      },
      messageStore: {
        recordSession() {},
        listSessionMessages: () => [],
      },
      async syncSessionMessages() {},
      scheduleSessionArchive() {},
      isAgentType(value: string) {
        return value === "codex";
      },
    } as unknown as SessionApiContext;
    const definition: PipelineDefinitionRecord = {
      id: "agent-timeout-retry",
      slug: "agent-timeout-retry",
      name: "agent-timeout-retry",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "agent-timeout-retry.json"),
      spec: {
        name: "agent-timeout-retry",
        input: { topic: "timeout" },
        steps: [
          {
            name: "agent",
            type: "agent",
            prompt: "Return a timeout result.",
            timeoutMs: 1000,
            assign: "$.agentRaw",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext,
      definition,
      registry: builtinPipelineFunctions,
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://callback.local",
    });

    expect(run.status).toBe("error");
    expect(createCount).toBe(1);
    expect(adapterSendCount).toBe(1);
    const [step] = store.listSteps(run.id);
    expect(step?.status).toBe("error");
    expect(step?.wingmanSessionId).toBe("retry-codex-session-1");
    await assertRuntimeViewer("agent-timeout-retries", store, run.id);
  });

  test("does not replay an agent step after uncertain delivery failure", async () => {
    const store = makeStore();
    let createCount = 0;
    let adapterSendCount = 0;
    const sessions = new Map<string, SessionSnapshot>();
    const adapter: AgentAdapter = {
      async fetchStatus() {
        return "stable";
      },
      async getPromptReadiness() {
        return { state: "ready", reason: "test-native-ready", retryAfterMs: 1, observedAt: Date.now() };
      },
      async sendMessage(content) {
        adapterSendCount += 1;
        if (adapterSendCount < 3) {
          throw new Error("Internal Server Error");
        }
        const urlMatch = content.match(/http:\/\/callback\.local\/api\/pipelines\/runs\/[^\s']+/);
        expect(urlMatch).not.toBeNull();
        const callbackUrl = new URL(urlMatch![0]);
        const segments = callbackUrl.pathname.split("/");
        const runId = decodeURIComponent(segments[4] ?? "");
        const stepId = decodeURIComponent(segments[6] ?? "");
        const token = callbackUrl.searchParams.get("token") ?? "";
        await acceptAgentCallback({
          store,
          runId,
          stepId,
          token,
          payload: {
            runId,
            stepId,
            status: "ok",
            result: { answer: "delivery retry delivered" },
          },
        });
      },
      deliversPromptsDirectly() {
        return true;
      },
      async fetchMessages() {
        return [];
      },
      async interruptCurrentTurn() {
        return false;
      },
      getEventsUrl() {
        return null;
      },
      async waitForReady() {},
      async dispose() {},
    };
    const sessionApiContext = {
      manager: {
        async createSession() {
          createCount += 1;
          const session = {
            id: `delivery-retry-codex-session-${createCount}`,
            agent: "codex",
            port: 50100 + createCount,
            name: "Pipeline delivery retry agent",
            status: "running",
            startedAt: new Date().toISOString(),
            workingDirectory: tempDir,
            command: [],
            logs: [],
            metadata: {},
          } as SessionSnapshot;
          sessions.set(session.id, session);
          return session;
        },
        getSession(id: string) {
          return sessions.get(id) ?? null;
        },
        getAdapter(id: string) {
          return sessions.has(id) ? adapter : null;
        },
        async stopSession(id: string) {
          sessions.delete(id);
          return true;
        },
      },
      agentHost: "localhost",
      buildAgentUrl(host: string, port: number, path: string) {
        return new URL(`http://${host}:${port}${path}`);
      },
      messageStore: {
        recordSession() {},
        listSessionMessages: () => [],
      },
      async syncSessionMessages() {},
      scheduleSessionArchive() {},
      isAgentType(value: string) {
        return value === "codex";
      },
    } as unknown as SessionApiContext;
    const definition: PipelineDefinitionRecord = {
      id: "agent-delivery-retry",
      slug: "agent-delivery-retry",
      name: "agent-delivery-retry",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "agent-delivery-retry.json"),
      spec: {
        name: "agent-delivery-retry",
        input: { topic: "delivery" },
        steps: [
          {
            name: "agent",
            type: "agent",
            prompt: "Return a delivery retry result.",
            assign: "$.agentRaw",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext,
      definition,
      registry: builtinPipelineFunctions,
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://callback.local",
    });

    expect(run.status).toBe("error");
    expect(createCount).toBe(1);
    expect(adapterSendCount).toBe(1);
    await assertRuntimeViewer("agent-delivery-retries", store, run.id);
    const refs = store.evidence.list(run.id);
    expect(refs.filter(ref => ref.kind === "executor_request").map(ref => ref.attempt)).toEqual([1]);
    const [step] = store.listSteps(run.id);
    expect(step?.status).toBe("error");
    expect(step?.wingmanSessionId).toBe("delivery-retry-codex-session-1");
  });

  test("runs parallel child steps and aggregates results", async () => {
    const store = makeStore();
    const definition: PipelineDefinitionRecord = {
      id: "parallel-test",
      slug: "parallel-test",
      name: "parallel-test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "parallel-test.json"),
      spec: {
        name: "parallel-test",
        input: { values: ["alpha", "beta", "gamma"] },
        steps: [
          {
            name: "fan-out",
            type: "parallel",
            source: "$.values",
            maxConcurrency: 2,
            itemInput: { pick: { value: "$item", index: "$index" } },
            step: {
              name: "uppercase",
              type: "code",
              function: "test.uppercase",
            },
            assign: "$.parallel",
          },
        ],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: {
        ...builtinPipelineFunctions,
        async "test.uppercase"(input) {
          return { value: String(input.value).toUpperCase(), index: input.index };
        },
      },
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    expect(run.status).toBe("ok");
    expect((run.result?.parallel as { ok?: number })?.ok).toBe(3);
    expect((run.result?.parallel as { items?: Array<{ result: { value: string } }> })?.items?.map((item) => item.result.value)).toEqual([
      "ALPHA",
      "BETA",
      "GAMMA",
    ]);
    expect(store.listSteps(run.id).map((step) => step.kind)).toEqual(["parallel", "code", "code", "code"]);
    await assertRuntimeViewer("parallel-items", store, run.id);
  });

  test("runs decisions classifiers in parallel and records individual failures", async () => {
    const store = makeStore();
    process.env.PIPELINE_CLASSIFIER_OPENROUTER_API_KEY = "test-key";
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { state?: { candidate?: { id?: string } } };
      const id = body.state?.candidate?.id;
      if (id === "broken") return new Response("not-json", { status: 200 });
      return new Response(JSON.stringify({
        id: `decision-${id}`,
        model: "typesafe/jev-test",
        provider: "TypeSafe",
        answers: { novelty: { type: "noul", noul: id === "new" ? 0.94 : 0.12 } },
        usage: { input_tokens: 10, output_tokens: 2, cost: 0.000001 },
      }), { status: 200 });
    }) as typeof fetch;
    const definition: PipelineDefinitionRecord = {
      id: "parallel-decisions",
      slug: "parallel-decisions",
      name: "parallel-decisions",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "parallel-decisions.json"),
      spec: {
        name: "parallel-decisions",
        input: { candidates: [{ id: "new" }, { id: "broken" }, { id: "old" }] },
        steps: [{
          name: "judge-candidates",
          type: "parallel",
          source: "$.candidates",
          itemKey: "id",
          itemInput: { pick: { candidate: "$item" } },
          step: {
            name: "judge-candidate",
            type: "classifier",
            provider: "openrouter",
            mode: "decisions",
            model: "~typesafe/jev-latest",
            prompt: "Judge only the supplied candidate.",
            failurePolicy: "record_error",
            retries: 1,
            questions: { novelty: { type: "noul", instructions: "Is `candidate` novel?" } },
          },
          assign: "$.judgments",
        }],
      },
    };

    const run = await runDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: builtinPipelineFunctions,
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    });

    const items = (run.result?.judgments as { items?: Array<{ result: Record<string, unknown> }> })?.items ?? [];
    expect(run.status).toBe("ok");
    expect(items.map((item) => item.result.shadowStatus)).toEqual(["ok", "error", "ok"]);
    expect(items[1]?.result).toMatchObject({ answers: {}, raw: null, authoritative: false });
    expect(store.listSteps(run.id).map((step) => step.kind)).toEqual(["parallel", "classifier", "classifier", "classifier"]);
  });

  test("stagger-starts parallel agent children while allowing active concurrency", async () => {
    process.env.PIPELINE_PARALLEL_POLL_MS = "5";
    const store = makeStore();
    const run = store.createRun({
      definitionId: "parallel-agent",
      name: "parallel-agent",
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      scope: "user",
      input: { values: ["alpha", "beta", "gamma", "delta"] },
    });
    let stepIndex = 0;
    const parent = store.createStep({
      runId: run.id,
      stepIndex: stepIndex++,
      name: "fan-out",
      kind: "parallel",
      input: run.input ?? {},
    });
    let launching = 0;
    let activeAgents = 0;
    let maxLaunching = 0;
    let maxActiveAgents = 0;

    const aggregate = await runParallelStep({
      store,
      registry: builtinPipelineFunctions,
      runId: run.id,
      current: run.input ?? {},
      nextStepIndex: () => stepIndex++,
      parentStep: {
        name: "fan-out",
        type: "parallel",
        source: "$.values",
        maxConcurrency: 4,
        agentLaunchConcurrency: 1,
        itemInput: { pick: { value: "$item" } },
        step: {
          name: "review",
          type: "agent",
          prompt: "Review the value.",
        },
      },
      parentStepId: parent.id,
      parentStepName: "fan-out",
      shouldRelaunchAgentChild: () => false,
      runAgentChild: async ({ childRecord, selectedInput }) => {
        launching += 1;
        activeAgents += 1;
        maxLaunching = Math.max(maxLaunching, launching);
        maxActiveAgents = Math.max(maxActiveAgents, activeAgents);
        await new Promise((resolve) => setTimeout(resolve, 20));
        store.setStepSession(childRecord.id, `session-${selectedInput.value}`);
        launching -= 1;
        await new Promise((resolve) => setTimeout(resolve, 80));
        store.completeStep({
          id: childRecord.id,
          status: "ok",
          result: { value: selectedInput.value },
          output: { value: selectedInput.value },
          wingmanSessionId: `session-${selectedInput.value}`,
        });
        activeAgents -= 1;
      },
    });

    expect(aggregate).toMatchObject({ total: 4, ok: 4, error: 0 });
    expect(maxLaunching).toBe(1);
    expect(maxActiveAgents).toBeGreaterThan(1);
  });

  test("retries parallel agent PM2 startup failures before marking the child failed", async () => {
    process.env.PIPELINE_PARALLEL_POLL_MS = "5";
    process.env.PIPELINE_PARALLEL_AGENT_START_RETRY_BACKOFF_MS = "1";
    const store = makeStore();
    const run = store.createRun({
      definitionId: "parallel-agent-retry",
      name: "parallel-agent-retry",
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      scope: "user",
      input: { values: ["alpha"] },
    });
    let stepIndex = 0;
    const parent = store.createStep({
      runId: run.id,
      stepIndex: stepIndex++,
      name: "fan-out",
      kind: "parallel",
      input: run.input ?? {},
    });
    let attempts = 0;

    const aggregate = await runParallelStep({
      store,
      registry: builtinPipelineFunctions,
      runId: run.id,
      current: run.input ?? {},
      nextStepIndex: () => stepIndex++,
      parentStep: {
        name: "fan-out",
        type: "parallel",
        source: "$.values",
        maxConcurrency: 1,
        agentStartupRetries: 1,
        step: {
          name: "review",
          type: "agent",
          prompt: "Review the value.",
        },
      },
      parentStepId: parent.id,
      parentStepName: "fan-out",
      shouldRelaunchAgentChild: () => false,
      runAgentChild: async ({ childRecord }) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("PM2 process pipeline-review failed to start within timeout");
        }
        store.setStepSession(childRecord.id, "session-alpha");
        store.completeStep({
          id: childRecord.id,
          status: "ok",
          result: { value: "alpha" },
          output: { value: "alpha" },
          wingmanSessionId: "session-alpha",
        });
      },
    });

    expect(attempts).toBe(2);
    expect(aggregate).toMatchObject({ total: 1, ok: 1, error: 0 });
  });

  test("relaunches a parallel agent child whose linked session disappears", async () => {
    process.env.PIPELINE_PARALLEL_POLL_MS = "5";
    const store = makeStore();
    const run = store.createRun({ definitionId: "parallel-orphan", name: "parallel-orphan", ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma", scope: "user", input: { values: ["alpha"] } });
    let stepIndex = 0;
    const parent = store.createStep({ runId: run.id, stepIndex: stepIndex++, name: "fan-out", kind: "parallel", input: run.input ?? {} });
    const liveSessions = new Set<string>();
    let attempts = 0;

    const aggregate = await runParallelStep({
      store, registry: builtinPipelineFunctions, runId: run.id, current: run.input ?? {}, nextStepIndex: () => stepIndex++,
      parentStep: { name: "fan-out", type: "parallel", source: "$.values", maxConcurrency: 1,
        step: { name: "review", type: "agent", prompt: "Review the value." } },
      parentStepId: parent.id, parentStepName: "fan-out",
      shouldRelaunchAgentChild: (child) => !child.wingmanSessionId || !liveSessions.has(child.wingmanSessionId),
      runAgentChild: async ({ childRecord }) => {
        attempts += 1;
        const sessionId = `session-${attempts}`;
        store.setStepSession(childRecord.id, sessionId);
        if (attempts === 1) return;
        liveSessions.add(sessionId);
        store.completeStep({ id: childRecord.id, status: "ok", result: { recovered: true }, output: { recovered: true }, wingmanSessionId: sessionId });
      },
    });

    expect(attempts).toBe(2);
    expect(aggregate).toMatchObject({ total: 1, ok: 1, error: 0 });
    expect(store.listChildSteps(parent.id)[0]?.wingmanSessionId).toBe("session-2");
  });

  test.each(["missing", "expired"])("does not replay an ordinary agent step after %s on resume", async (recovery) => {
    const store = makeStore();
    const definition: PipelineDefinitionRecord = { id: "orphan-resume", slug: "orphan-resume", name: "orphan-resume",
      scope: "user", ownerAlias: "alpha-beta-gamma", path: join(tempDir, "orphan-resume.json"),
      spec: { name: "orphan-resume", input: { topic: "recovery" },
        steps: [{ name: "agent", type: "agent", prompt: "Recover the work.", assign: "$.agentRaw" }] } };
    const run = store.createRun({ definitionId: definition.id, definitionPath: definition.path, name: definition.name,
      ownerNpub: "npub-test", ownerAlias: "alpha-beta-gamma", scope: "user", input: definition.spec.input! });
    store.composition.pin(run.id, definition, {});
    const step = store.createStep({ runId: run.id, stepIndex: 0, name: "agent", kind: "agent", input: run.input ?? {},
      callbackToken: "orphan-token" });
    store.evidence.capture({ runId: run.id, stepId: step.id, kind: "executor_request", scope: "agent_invocation_prompt_persistent_session_not_full_conversation", value: { prompt: "Previously delivered invocation" }, attempt: 1 });
    store.setStepSession(step.id, "archived-session");
    store.setRunActiveStep(run.id, step.id);
    if (recovery === "expired") {
      const getStep = store.getStep.bind(store);
      store.getStep = (id) => {
        const record = getStep(id);
        return record && id === step.id ? { ...record, startedAt: "2000-01-01T00:00:00.000Z" } : record;
      };
    }
    const replacement = { id: "replacement-session", agent: "codex", port: 49999, name: "replacement", status: "running",
      startedAt: new Date().toISOString(), workingDirectory: tempDir, command: [], logs: [], metadata: {} } as SessionSnapshot;
    const adapter = {
      fetchStatus: async () => "stable",
      getPromptReadiness: async () => ({ state: "ready", reason: "test", retryAfterMs: 1, observedAt: Date.now() }),
      sendMessage: async (content: string) => {
        const callbackUrl = new URL(content.match(/http:\/\/callback\.local\/api\/pipelines\/runs\/[^\s']+/)![0]!);
        await acceptAgentCallback({ store, runId: run.id, stepId: step.id,
          token: callbackUrl.searchParams.get("token"), payload: { runId: run.id, stepId: step.id, status: "ok", result: { recovered: true } } });
      },
      deliversPromptsDirectly: () => true,
      fetchMessages: async () => [],
      waitForReady: async () => {},
      interruptCurrentTurn: async () => false,
      getEventsUrl: () => null,
      dispose: async () => {},
    } as unknown as AgentAdapter;
    let replacementLive = false;
    const sessionApiContext = { manager: {
      createSession: async () => { replacementLive = true; return replacement; },
      getSession: (id: string) => recovery === "expired" && id === "archived-session" ? { ...replacement, id } : replacementLive && id === replacement.id ? replacement : null,
      getAdapter: (id: string) => id === replacement.id ? adapter : null,
      updateSessionMetadata: () => replacement,
      stopSession: async () => { replacementLive = false; return true; },
    }, agentHost: "localhost", buildAgentUrl: (host: string, port: number, path: string) => new URL(`http://${host}:${port}${path}`),
    messageStore: { recordSession() {}, listSessionMessages: () => [] }, syncSessionMessages: async () => {}, scheduleSessionArchive() {},
    isAgentType: (value: string) => value === "codex" } as unknown as SessionApiContext;

    const resumed = await resumeDeclarativePipeline({ store, sessionApiContext, definition, registry: builtinPipelineFunctions,
      input: definition.spec.input!, ownerNpub: "npub-test", ownerAlias: "alpha-beta-gamma", callbackOrigin: "http://callback.local" }, run.id);

    expect(resumed?.status).toBe("error");
    expect(resumed?.error).toContain(recovery === "missing" ? "inspect its saved work" : "callback");
    expect(replacementLive).toBe(false);
    expect(store.getStep(step.id)?.wingmanSessionId).toBe("archived-session");
    expect(store.evidence.list(run.id).filter(ref => ref.kind === "executor_request").map(ref => ref.attempt)).toEqual([1]);
    await assertRuntimeViewer("orphan-agent-resume", store, run.id);
  });

  test("resumes a run after an agent callback completed during downtime", async () => {
    const store = makeStore();
    const definition: PipelineDefinitionRecord = {
      id: "resume-test",
      slug: "resume-test",
      name: "resume-test",
      scope: "user",
      ownerAlias: "alpha-beta-gamma",
      path: join(tempDir, "resume-test.json"),
      spec: {
        name: "resume-test",
        input: { seed: true },
        steps: [
          {
            name: "prepare",
            type: "code",
            function: "test.prepare",
            assign: "$.prepared",
          },
          {
            name: "agent",
            type: "agent",
            prompt: "Return a decision.",
            assign: "$.agentRaw",
          },
          {
            name: "finalise",
            type: "code",
            function: "test.finalise",
          },
        ],
      },
    };
    const run = store.createRun({
      definitionId: definition.id,
      definitionPath: definition.path,
      name: definition.name,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      scope: "user",
      input: definition.spec.input!,
    });
    store.composition.pin(run.id, definition, {});
    const prepared = { seed: true, prepared: { ok: true } };
    store.updateRunProgress(run.id, prepared, 1);
    const agentStep = store.createStep({
      runId: run.id,
      stepIndex: 1,
      name: "agent",
      kind: "agent",
      input: prepared,
      callbackToken: "secret-token",
    });
    store.setRunActiveStep(run.id, agentStep.id);

    await acceptAgentCallback({
      store,
      runId: run.id,
      stepId: agentStep.id,
      token: "secret-token",
      payload: { runId: run.id, stepId: agentStep.id, status: "ok", result: { decision: "continue" } },
    });

    const resumed = await resumeDeclarativePipeline({
      store,
      sessionApiContext: {} as never,
      definition,
      registry: {
        ...builtinPipelineFunctions,
        async "test.prepare"() {
          return { ok: true };
        },
        async "test.finalise"(input) {
          return { done: true, decision: (input.agentRaw as { decision?: string }).decision };
        },
      },
      input: definition.spec.input!,
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      callbackOrigin: "http://localhost",
    }, run.id);

    expect(resumed?.status).toBe("ok");
    expect(resumed?.result).toEqual({ done: true, decision: "continue" });
    expect(store.listSteps(run.id).map((step) => step.name)).toEqual(["agent", "finalise"]);
  });
});

describe("acceptAgentCallback", () => {
  test("requires the callback token and stores accepted callbacks", async () => {
    const store = makeStore();
    const run = store.createRun({
      definitionId: "definition",
      name: "definition",
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      scope: "user",
      input: {},
    });
    const step = store.createStep({
      runId: run.id,
      stepIndex: 0,
      name: "agent",
      kind: "agent",
      input: {},
      callbackToken: "secret-token",
    });

    const rejected = await acceptAgentCallback({
      store,
      runId: run.id,
      stepId: step.id,
      token: "wrong-token",
      payload: { runId: run.id, stepId: step.id, status: "ok", result: {} },
    });

    expect(rejected.status).toBe(401);
    expect(store.getStep(step.id)?.status).toBe("running");

    const accepted = await acceptAgentCallback({
      store,
      runId: run.id,
      stepId: step.id,
      token: "secret-token",
      payload: { runId: run.id, stepId: step.id, status: "ok", result: { answer: "done" } },
    });

    expect(accepted.status).toBe(200);
    expect(store.getStep(step.id)?.result).toEqual({ answer: "done" });
    expect(store.listCallbacksForStep(step.id).map((callback) => callback.accepted)).toEqual([0, 1]);
  });

  test("rejects late callbacks after a step is cancelled", async () => {
    const store = makeStore();
    const run = store.createRun({
      definitionId: "definition",
      name: "definition",
      ownerNpub: "npub-test",
      ownerAlias: "alpha-beta-gamma",
      scope: "user",
      input: {},
    });
    const step = store.createStep({
      runId: run.id,
      stepIndex: 0,
      name: "agent",
      kind: "agent",
      input: {},
      callbackToken: "secret-token",
    });
    store.cancelRun(run.id, "Stopped by test");

    const rejected = await acceptAgentCallback({
      store,
      runId: run.id,
      stepId: step.id,
      token: "secret-token",
      payload: { runId: run.id, stepId: step.id, status: "ok", result: { answer: "late" } },
    });

    expect(rejected.status).toBe(409);
    expect(store.getStep(step.id)?.status).toBe("cancelled");
    expect(store.getStep(step.id)?.result).toBeNull();
    expect(store.listCallbacksForStep(step.id).map((callback) => callback.accepted)).toEqual([0]);
  });
});
