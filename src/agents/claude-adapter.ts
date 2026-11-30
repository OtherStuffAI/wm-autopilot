import { validateInterviewReply } from "./scoped-interview/reply.ts";
import { InterviewTools, verifyInterviewInit } from "./scoped-interview/tools.ts";
import type { ScopedInterviewInput } from "./scoped-interview/contract.ts";
import { subscribeSessionApprovalChanges } from "./session-approval-policy";
import { ClaudeSdkPermissions } from "./claude-sdk-permissions";
import { randomUUID } from "node:crypto";
import { startup, type Query, type WarmQuery } from "@anthropic-ai/claude-agent-sdk";
import type { AgentAdapter, AdapterSessionContext, AdapterStreamEvent, PromptReadiness } from "./agent-adapter";
import type { AgentMessage, AgentReadyOptions } from "./agent-client";
import type { AgentRuntimeStatus } from "../types/agent-status";
import { ClaudeEventNormalizer } from "./claude-event-normalizer";
import { buildClaudeSdkOptions, sanitizeClaudeSdkError } from "./claude-sdk-options";
import { NativeSdkActivity } from "./native-sdk-contract";
import { isModelUnavailableError } from "../settings/harness-models";

import { beginClaudeTurn, completeClaudeTurn } from "../sessions/claude-turn-journal";

type State = "initializing" | "ready" | "busy" | "failed" | "disposed";

/** Autopilot owns lifecycle; the official SDK owns only its Claude subprocess. */
export class ClaudeAdapter implements AgentAdapter {
  private readonly interview: InterviewTools | null;
  private interviewDurationMs = 90_000;
  private completedOutput: Record<string, unknown> = {};

  configureScopedInterview(input: ScopedInterviewInput, durationMs: number, imageContext?: import("./scoped-interview/attachment.ts").InterviewImageContext): void {
    if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 90_000) throw Error("Invalid interview deadline");
    if (!this.interview || this.activeTurn) throw Error("Interview configuration unavailable or active");
    this.interview.configure(input,imageContext); this.interviewDurationMs = durationMs;
  }
  getCompletedTurnOutput(): Record<string, unknown> | undefined { return this.interview ? this.completedOutput : undefined; }

  private state: State = "initializing";
  private warm: WarmQuery | null = null;
  private query: Query | null = null;
  private startPromise: Promise<void> | null = null;
  private abortController: AbortController | null = null;
  private failure: Error | null = null;
  private sessionId: string | null;
  private resume: boolean;
  private activeTurn: Promise<string> | null = null;
  private runningModel: string | null = null;
  /** Selected model; cleared once if Claude reports it unavailable. */
  private model: string | undefined;
  private readonly listeners = new Set<(event: AdapterStreamEvent) => void>();
  private readonly unsubscribeApproval: () => void;
  private readonly permissions: ClaudeSdkPermissions;
  private readonly activity: NativeSdkActivity;

  constructor(private readonly context: AdapterSessionContext, private readonly start: typeof startup = startup) {
    this.activity = new NativeSdkActivity((message) => this.emit({ type: "message", message }), context.nativeSdkPersistence);
    this.interview = context.executionProfile === "scoped-interview" ? new InterviewTools() : null;
    this.permissions = new ClaudeSdkPermissions(context.id, (permission) => this.emit({ type: "permission", permission }),
      (text) => sanitizeClaudeSdkError(new Error(text), context.env).message,
      context.providerAutoApprove, (text) => this.activity.upsert(`consent:${randomUUID()}`, "agent-tools", text),
      (permissionId) => this.emit({ type: "permission-resolved", permissionId }));
    this.unsubscribeApproval = subscribeSessionApprovalChanges(() => this.reconcilePermissionMode());
    this.activity.hydrate((context.nativeSdkHistory ?? []).map((message) => ({
      ...message, content: sanitizeClaudeSdkError(new Error(message.content), context.env).message,
    })));
    this.sessionId = context.claudeSessionId ?? null;
    this.resume = context.claudeResume ?? false;
    this.model = context.model || undefined;
    void this.waitForReady().catch(() => { /* Readiness exposes the stored startup failure. */ });
  }

  async fetchStatus(): Promise<AgentRuntimeStatus | null> {
    if (this.state === "disposed" || this.state === "failed") return null;
    return this.state === "ready" ? "stable" : "running";
  }

  async getPromptReadiness(): Promise<PromptReadiness> {
    const state = this.state === "ready" ? "ready" : this.state === "busy" ? "busy"
      : this.state === "initializing" ? "starting" : "unreachable";
    return { state, reason: `claude-sdk-${this.state}`, retryAfterMs: 250, observedAt: Date.now() };
  }

  async waitForReady(options?: AgentReadyOptions): Promise<void> {
    if (this.state === "disposed") throw new Error("ClaudeAdapter has been disposed");
    if (this.failure) throw this.failure;
    if (this.state === "busy" || this.warm) return;
    this.startPromise ??= this.initialize(options?.timeoutMs ?? 30_000).finally(() => { this.startPromise = null; });
    await this.startPromise;
  }

  private async initialize(timeoutMs: number): Promise<void> {
    this.setState("initializing");
    const controller = new AbortController();
    this.abortController = controller;
    try {
      const options = await buildClaudeSdkOptions({
        ...this.context, model: this.model, claudeSessionId: this.sessionId ?? undefined, claudeResume: this.resume,
      }, controller, this.interview ?? undefined);
      if (!this.interview) options.canUseTool = this.permissions.canUseTool;
      const warm = await this.start({ options, initializeTimeoutMs: timeoutMs });
      if (this.state === "disposed" || controller.signal.aborted) {
        warm.close();
        throw new Error("Claude SDK initialization cancelled");
      }
      this.warm = warm;
      this.setState("ready");
    } catch (error) {
      this.failure = sanitizeClaudeSdkError(error, this.context.env);
      this.setState("failed");
      throw this.failure;
    }
  }

  async sendMessage(content: string): Promise<void> {
    try {
      await this.runTurn(content);
    } catch (error) {
      if (!this.model || !isModelUnavailableError(error) || this.state === "disposed") throw error;
      const failedModel = this.model;
      this.model = undefined;
      this.runningModel = null;
      // The failed turn produced no conversation worth resuming; start clean on the default model.
      this.sessionId = this.context.claudeSessionId ?? null;
      this.resume = this.context.claudeResume ?? false;
      this.context.onModelFallback?.(failedModel, error instanceof Error ? error.message : String(error));
      this.activity.upsert(`model-fallback:${randomUUID()}`, "agent-tools",
        `Model ${failedModel} is unavailable; retrying with the default model.`);
      await this.runTurn(content);
    }
  }

  /** Completed-turn calls never retry or substitute a configured model. */
  async sendCompletedMessage(content: string): Promise<string> {
    return this.runTurn(content, true);
  }

  private async runTurn(content: string, durable = false): Promise<string> {
    if (this.activeTurn) throw new Error("Claude SDK already has an active turn");
    const turn = this.executeTurn(content,durable);
    this.activeTurn = turn;
    try { return await turn; } finally { if(this.activeTurn===turn)this.activeTurn=null; }
  }

  private async executeTurn(content: string, durable: boolean): Promise<string> {
    if (this.state === "busy") throw new Error("Claude SDK already has an active turn");
    if (this.interview && !durable) throw Error("Scoped interview requires completed-turn delivery");
    await this.waitForReady();
    // Another caller may have claimed the warm process while readiness awaited.
    if (!this.warm) throw new Error("Claude SDK is not ready for a new turn");
    const warm = this.warm;
    const controller = this.abortController!;
    this.completedOutput = {};
    const turnId = randomUUID();
    this.activity.beginTurn(turnId);
    const redact = (text: string) => sanitizeClaudeSdkError(new Error(text), this.context.env).message;
    const normalizer = new ClaudeEventNormalizer(this.activity, turnId, redact);
    let journalId: string | null = null;
    if (durable) {
      if (!this.sessionId) throw new Error("Claude completed turn requires a preallocated native identity");
      if (!this.context.workingDirectory) throw new Error("Claude completed turn requires a directory");
      journalId = beginClaudeTurn({nativeSessionId:this.sessionId,directory:this.context.workingDirectory!},content);
    }
    this.warm = null;
    const journalSessionId = this.sessionId;
    this.setState("busy");
    this.activity.upsert(`${turnId}:user`, "user", redact(content));
    const deadline = this.interview ? setTimeout(() => { controller.abort(); this.query?.close(); }, this.interviewDurationMs) : null;
    try {
      this.interview?.begin(controller.signal);
      this.query = warm.query(content);
      if (this.context.claudeSkipPermissions && this.context.providerApprovalConfigured?.()) {
        await this.query.setPermissionMode("default");
      }
      let completed = false;
      let verifiedInit = !this.interview;
      let nativeConfiguration: Record<string, unknown> | undefined;
      let reply = "";
      for await (const message of this.query) {
        if (controller.signal.aborted) throw new Error("Agent turn interrupted.");
        if (message.type === "system" && message.subtype === "init") {
          if (durable && message.session_id !== journalSessionId) throw new Error("Claude native identity changed");
          this.captureSession(message.session_id);
          this.runningModel = message.model;
          if (this.interview) { verifyInterviewInit(message, this.context.workingDirectory!); this.interview.confirmInit(); verifiedInit = true; nativeConfiguration = {tools:message.tools,mcpServers:message.mcp_servers,permissionMode:message.permissionMode,plugins:message.plugins,skills:message.skills}; }
          const wingman = message.mcp_servers.find((server) => server.name === "wingman");
          if (!this.interview && wingman?.status !== "connected") throw new Error("Claude SDK Wingman MCP server is not connected");
        }
        if (message.type === "result") {
          if (message.origin?.kind === "task-notification") continue;
          if (durable && message.session_id !== journalSessionId) throw new Error("Claude terminal native identity changed");
          if (!verifiedInit) throw Error("Native interview configuration not verified");
          this.captureSession(message.session_id);
          reply = normalizer.complete(message);
          if (this.interview) reply = validateInterviewReply(reply);
          if (this.interview) this.completedOutput = {executionProfile: "scoped-interview", nativeConfiguration, sourceReceipts: [...this.interview.receipts]};
          if (journalId) completeClaudeTurn({nativeSessionId:journalSessionId!,directory:this.context.workingDirectory!},journalId,reply,this.completedOutput);
          completed = true;
          break;
        }
        normalizer.accept(message);
      }
      if (!completed) throw new Error("Native completed assistant output missing");
      return reply;
    } catch (error) {
      const failure = controller.signal.aborted
        ? Object.assign(new Error("Agent turn interrupted."), { code: "agent_turn_interrupted" })
        : sanitizeClaudeSdkError(error, this.context.env);
      normalizer.abort();
      this.activity.upsert(`${turnId}:error`, "agent-error", failure.message);
      throw failure;
    } finally {
      if (deadline) clearTimeout(deadline);
      this.interview?.end();
      this.permissions.cancel();
      this.query?.close();
      this.query = null;
      warm.close();
      this.abortController = null;
      this.setState("ready");
    }
  }

  deliversPromptsDirectly(): boolean { return true; }
  getEventsUrl(): null { return null; }
  getSessionId(): string | null { return this.resume ? this.sessionId : null; }
  getPendingPermissions() { return this.permissions.list(); }
  async respondToPermission(id: string, response: "once" | "always" | "reject"): Promise<boolean> {
    return this.permissions.respond(id, response);
  }
  getRunningModel(): string | null { return this.runningModel; }
  persistsMessages(): boolean { return Boolean(this.context.nativeSdkPersistence); }

  async fetchMessages(): Promise<AgentMessage[]> { return this.activity.snapshot(); }

  subscribeToEvents(listener: (event: AdapterStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async interruptCurrentTurn(): Promise<boolean> {
    if (this.state !== "busy" || !this.abortController) return false;
    this.permissions.cancel();
    this.abortController.abort();
    this.query?.close();
    return true;
  }

  async dispose(): Promise<void> {
    this.setState("disposed");
    this.unsubscribeApproval();
    this.permissions.dispose();
    this.abortController?.abort();
    this.query?.close();
    this.warm?.close();
    this.warm = null;
    this.listeners.clear();
    await this.activeTurn?.catch(() => {});
    this.activity.clear();
  }

  private reconcilePermissionMode(): void {
    if (this.interview || !this.context.claudeSkipPermissions || !this.context.providerApprovalConfigured?.()) return;
    if (this.query) {
      void this.query.setPermissionMode("default").catch((error) => {
        this.activity.upsert(`consent-error:${randomUUID()}`, "agent-error",
          "Failed to apply manual provider permission mode: " + sanitizeClaudeSdkError(error, this.context.env).message);
        void this.interruptCurrentTurn();
      });
    } else if (this.warm) {
      this.warm.close();
      this.warm = null;
    }
  }

  private captureSession(id: string): void {
    if (!id) throw new Error("Claude SDK native session identity is missing");
    this.sessionId = id;
    this.resume = true;
    this.context.onNativeSessionId?.(id);
  }

  private setState(next: State): void {
    if (this.state === "disposed" || this.state === next) return;
    this.state = next;
    this.emit({ type: "status", status: next === "ready" ? "stable"
      : next === "disposed" || next === "failed" ? null : "running" });
  }

  private emit(event: AdapterStreamEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* Subscriber failures cannot change SDK lifecycle. */ }
    }
  }
}
