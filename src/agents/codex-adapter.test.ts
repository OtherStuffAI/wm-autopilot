import { describe, expect, mock, test } from "bun:test";

import type { AdapterSessionContext } from "./agent-adapter";

// A manually-driven async stream of Codex ThreadEvents so the test can inspect
// adapter state between individual streaming updates.
function createControlledStream() {
  const queue: unknown[] = [];
  const waiters: Array<(value: IteratorResult<unknown>) => void> = [];
  let done = false;

  const events = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<unknown>> {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift(), done: false });
          }
          if (done) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };

  return {
    events,
    emit(event: unknown) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter({ value: event, done: false });
      } else {
        queue.push(event);
      }
    },
    end() {
      done = true;
      const waiter = waiters.shift();
      if (waiter) {
        waiter({ value: undefined, done: true });
      }
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

import { CodexAdapter, extractCodexErrorMessage } from "./codex-adapter";

describe("extractCodexErrorMessage", () => {
  test("unwraps codex JSON error envelopes", () => {
    const raw = JSON.stringify({
      detail: "The 'gpt-5.5' model requires a newer version of Codex.",
    });
    expect(extractCodexErrorMessage(raw)).toBe(
      "The 'gpt-5.5' model requires a newer version of Codex.",
    );
  });

  test("falls back to the message field when no detail is present", () => {
    expect(extractCodexErrorMessage(JSON.stringify({ message: "boom" }))).toBe("boom");
  });

  test("returns plain strings unchanged", () => {
    expect(extractCodexErrorMessage("something went wrong")).toBe("something went wrong");
  });

  test("returns a default for empty input", () => {
    expect(extractCodexErrorMessage("")).toBe("Codex turn failed");
    expect(extractCodexErrorMessage(null)).toBe("Codex turn failed");
  });

  test("returns malformed JSON verbatim", () => {
    expect(extractCodexErrorMessage("{not json")).toBe("{not json");
  });
});

describe("CodexAdapter.fetchMessages in-flight assistant", () => {
  function baseContext(): AdapterSessionContext {
    return {
      id: "session-1",
      port: 3700,
      agent: "codex",
      host: "127.0.0.1",
      workingDirectory: "/tmp",
      env: {},
    };
  }

  test("uses the configured Codex executable and surfaces launch failures", async () => {
    let options: Record<string, unknown> | undefined;
    const thread = {
      id: null,
      runStreamed: mock(async () => {
        throw new Error("spawn /configured/codex ENOENT");
      }),
    };
    mock.module("@openai/codex-sdk", () => ({
      Codex: class {
        constructor(input: Record<string, unknown>) { options = input; }
        startThread() { return thread; }
      },
    }));

    const adapter = new CodexAdapter({ ...baseContext(), codexCli: "/configured/codex" });
    await adapter.waitForReady({ timeoutMs: 1000, pollIntervalMs: 10 });
    await expect(adapter.sendMessage("hello")).rejects.toThrow("ENOENT");

    expect(options?.codexPathOverride).toBe("/configured/codex");
    expect((await adapter.fetchMessages()).at(-1)).toMatchObject({
      role: "agent-error",
      content: "spawn /configured/codex ENOENT",
    });
  });

  test("exposes the streaming assistant mid-turn and a single copy after completion", async () => {
    const stream = createControlledStream();
    const thread = {
      id: "thread-1",
      runStreamed: mock(async () => ({ events: stream.events })),
    };

    mock.module("@openai/codex-sdk", () => ({
      Codex: class {
        startThread() {
          return thread;
        }
        resumeThread() {
          return thread;
        }
      },
    }));

    const adapter = new CodexAdapter(baseContext());
    await adapter.waitForReady({ timeoutMs: 1000, pollIntervalMs: 10 });

    const turn = adapter.sendMessage("hi");
    await flush();

    // User message is recorded immediately; assistant has not streamed yet.
    expect(await adapter.fetchMessages()).toEqual([
      { role: "user", content: "hi", createdAt: expect.any(String) },
    ]);

    stream.emit({ type: "item.updated", item: { id: "a1", type: "agent_message", text: "Hel" } });
    await flush();

    // The in-flight assistant bubble must be visible to snapshot consumers.
    let snapshot = await adapter.fetchMessages();
    expect(snapshot).toHaveLength(2);
    expect(snapshot[1]).toMatchObject({ role: "assistant", content: "Hel" });

    stream.emit({ type: "item.updated", item: { id: "a1", type: "agent_message", text: "Hello" } });
    await flush();

    snapshot = await adapter.fetchMessages();
    expect(snapshot).toHaveLength(2);
    expect(snapshot[1]).toMatchObject({ role: "assistant", content: "Hello" });

    stream.emit({ type: "item.completed", item: { id: "a1", type: "agent_message", text: "Hello" } });
    stream.emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
    stream.end();
    await turn;

    // After completion there is exactly one assistant message — no duplicate
    // from the committed history plus a lingering pending bubble.
    const final = await adapter.fetchMessages();
    expect(final).toHaveLength(2);
    expect(final[1]).toMatchObject({ role: "assistant", content: "Hello" });
  });

  test("publishes the last completed agent message without earlier commentary", async () => {
    const stream = createControlledStream();
    const thread = {
      id: "thread-2",
      runStreamed: mock(async () => ({ events: stream.events })),
    };
    mock.module("@openai/codex-sdk", () => ({
      Codex: class {
        startThread() { return thread; }
        resumeThread() { return thread; }
      },
    }));

    const adapter = new CodexAdapter(baseContext());
    await adapter.waitForReady({ timeoutMs: 1000, pollIntervalMs: 10 });
    const turn = adapter.sendMessage("What do you think?");
    await flush();

    stream.emit({ type: "item.completed", item: { id: "commentary-1", type: "agent_message", text: "I’ll check." } });
    await flush();
    expect((await adapter.fetchMessages()).at(-1)?.content).toBe("I’ll check.");

    stream.emit({ type: "item.completed", item: { id: "commentary-2", type: "agent_message", text: "I found the details." } });
    stream.emit({ type: "item.updated", item: { id: "final", type: "agent_message", text: "My answer" } });
    await flush();
    expect((await adapter.fetchMessages()).at(-1)?.content).toBe("My answer");

    stream.emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: "My answer." } });
    stream.emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
    stream.end();
    await turn;

    expect(await adapter.fetchMessages()).toEqual([
      { role: "user", content: "What do you think?", createdAt: expect.any(String) },
      { role: "assistant", content: "My answer.", createdAt: expect.any(String) },
    ]);
  });
});


test("completed message rejects final text without native turn completion", async () => {
  const stream = createControlledStream();
  const thread = { id: "completion-thread", runStreamed: mock(async () => ({ events: stream.events })) };
  mock.module("@openai/codex-sdk", () => ({ Codex: class { startThread() { return thread; } } }));
  const adapter = new CodexAdapter({ id: "completion-session", port: 3700, agent: "codex", host: "127.0.0.1", workingDirectory: "/tmp", env: {} });
  await adapter.waitForReady({ timeoutMs: 1000, pollIntervalMs: 10 });
  const turn = adapter.sendCompletedMessage("input");
  await flush();
  stream.emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: "Premature text" } });
  stream.end();
  await expect(turn).rejects.toThrow("Native completed assistant output missing");
});

test("completed message returns only final text after native completion", async () => {
  const stream = createControlledStream();
  const thread = { id: "completion-thread", runStreamed: mock(async () => ({ events: stream.events })) };
  mock.module("@openai/codex-sdk", () => ({ Codex: class { startThread() { return thread; } } }));
  const adapter = new CodexAdapter({ id: "completion-session", port: 3700, agent: "codex", host: "127.0.0.1", workingDirectory: "/tmp", env: {} });
  await adapter.waitForReady({ timeoutMs: 1000, pollIntervalMs: 10 });
  const turn = adapter.sendCompletedMessage("input");
  await flush();
  stream.emit({ type: "item.completed", item: { id: "commentary", type: "agent_message", text: "Thinking" } });
  stream.emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: "Completed text" } });
  stream.emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  stream.end();
  expect(await turn).toBe("Completed text");
});

test("retries once on the default model when Codex rejects the selected model", async () => {
  const failing = createControlledStream();
  const recovering = createControlledStream();
  const threadOptions: Array<Record<string, unknown>> = [];
  const threads = [
    { id: "failed-thread", runStreamed: mock(async () => ({ events: failing.events })) },
    { id: "default-thread", runStreamed: mock(async () => ({ events: recovering.events })) },
  ];
  mock.module("@openai/codex-sdk", () => ({
    Codex: class {
      startThread(options: Record<string, unknown>) { threadOptions.push(options); return threads[threadOptions.length - 1]; }
    },
  }));
  const fallbacks: string[] = [];
  const durable = new Map<string, import("./agent-client").AgentMessage>();
  const adapter = new CodexAdapter({
    id: "fallback-session", port: 3700, agent: "codex", host: "127.0.0.1", workingDirectory: "/tmp", env: {},
    nativeSdkPersistence: { save: message => { durable.set(message.messageId!, { ...message }); },
      createdAt: id => durable.get(id)?.createdAt,
      currentTurn: turnId => [...durable.values()].filter(message => !turnId || message.turnId === turnId) },
    model: "gpt-bogus-9", onModelFallback: (model) => { fallbacks.push(model); },
  });
  await adapter.waitForReady({ timeoutMs: 1000, pollIntervalMs: 10 });
  const turn = adapter.sendCompletedMessage("input");
  await flush();
  failing.emit({ type: "turn.failed", error: { message: "The 'gpt-bogus-9' model is not supported when using Codex with a ChatGPT account." } });
  failing.end();
  await flush();
  recovering.emit({ type: "item.completed", item: { type: "command_execution", id: "tool", command: "fixture", status: "completed", aggregated_output: "retry tool output" } });
  recovering.emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: "Recovered" } });
  recovering.emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  recovering.end();
  expect(await turn).toBe("Recovered");
  expect(threadOptions[0]?.model).toBe("gpt-bogus-9");
  expect(threadOptions[1]?.model).toBeUndefined();
  expect(fallbacks).toEqual(["gpt-bogus-9"]);
  const snapshot = await adapter.fetchMessages();
  expect(snapshot.filter(message => message.role === "user")).toHaveLength(1);
  expect(snapshot.find(message => message.role === "agent-tools")?.content).toContain("retry tool output");
  expect(snapshot.at(-1)?.content).toBe("Recovered");
  expect(new Set(snapshot.map(message => message.turnId)).size).toBe(1);
  expect(durable.size).toBe(3);
});

test("disposal aborts and awaits native stream settlement before confirming a stopped writer",async()=>{
 const stream=createControlledStream();let aborted=false;
 const thread={id:'stop-thread',runStreamed:mock(async(_content:string,options:any)=>{options.signal.addEventListener('abort',()=>{aborted=true});return {events:stream.events}})};
 mock.module('@openai/codex-sdk',()=>({Codex:class{startThread(){return thread}}}));
 const adapter=new CodexAdapter({id:'stop-session',port:3700,agent:'codex',host:'127.0.0.1',workingDirectory:'/tmp',env:{}});await adapter.waitForReady({timeoutMs:1000,pollIntervalMs:10});
 const turn=adapter.sendCompletedMessage('work');const outcome=turn.catch(error=>error);await flush();let stopped=false;
 const disposal=adapter.dispose().then(()=>{stopped=true});await flush();expect(aborted).toBe(true);expect(stopped).toBe(false);
 stream.end();await disposal;await outcome;expect(stopped).toBe(true);await expect(adapter.sendCompletedMessage('late')).rejects.toThrow('not ready');
});

test("durable SDK user, streaming and final share stable identity with no duplicate events", async () => {
  const stream = createControlledStream();
  const thread = { id: "stable-id", runStreamed: async () => ({ events: stream.events }) };
  mock.module("@openai/codex-sdk", () => ({ Codex: class { startThread() { return thread; } } }));
  const saved = new Map<string, import("./agent-client").AgentMessage>();
  const events: import("./agent-client").AgentMessage[] = [];
  const adapter = new CodexAdapter({ id: "stable", port: 0, agent: "codex", host: "127.0.0.1", workingDirectory: "/tmp",
    nativeSdkPersistence: { save: (message) => { saved.set(message.messageId!, { ...message }); },
      createdAt: (id) => saved.get(id)?.createdAt, currentTurn: () => [...saved.values()] } });
  adapter.subscribeToEvents(event => { if (event.type === "message") events.push(event.message); });
  const turn = adapter.sendMessage("same prompt");
  await flush();
  stream.emit({ type: "item.updated", item: { id: "answer", type: "agent_message", text: "partial" } });
  await flush();
  const partial = (await adapter.fetchMessages()).find(message => message.role === "agent-streaming")!;
  expect(partial).toBeDefined();
  stream.emit({ type: "item.completed", item: { id: "answer", type: "agent_message", text: "complete" } });
  stream.emit({ type: "turn.completed", usage: {} }); stream.end(); await turn;
  const final = (await adapter.fetchMessages()).find(message => message.role === "assistant")!;
  expect(final.messageId).toBe(partial.messageId);
  expect(final.createdAt).toBe(partial.createdAt);
  expect(final.content).toBe("complete");
  expect(events.filter(message => message.role === "user")).toHaveLength(1);
  expect(new Set(events.filter(message => message.role !== "user").map(message => message.messageId)).size).toBe(1);
  expect(saved.size).toBe(2);
  await adapter.dispose();
});
