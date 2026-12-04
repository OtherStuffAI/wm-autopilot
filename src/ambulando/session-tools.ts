import { applyFlightDeckMentions } from "../mcp/flightdeck-mentions";
import type { SessionSnapshot } from "../agents/process-manager";
import type { CapabilityBroker } from "../signing/capability-broker";
import {
  AppDataError,
  bindingKey,
  object,
  uuid,
  type JsonRecord,
} from "../app-data/client";
import { appToolRequestSigner } from "./request-signer";
import type { AppConsumerHost } from "./host";
import { sha256, type VerifiedMessageSource } from "./message-source";

export function createFreshAppToolHandler(deps: {
  host: () => AppConsumerHost | null;
  broker: CapabilityBroker;
  session: (id: string) => SessionSnapshot | null;
}) {
  return async (
    sessionId: string,
    action: string,
    body: JsonRecord,
    request: Request,
  ): Promise<Response | null> => {
    const session = deps.session(sessionId),
      binding = session?.metadata?.ambulandoFreshBinding;
    if (!binding) return null;
    const host = deps.host();
    if (!host) throw new AppDataError("fresh_runtime_unavailable");
    const subscriptionId = session.metadata?.flightdeckSubscriptionId;
    if (!subscriptionId) throw new AppDataError("fresh_subscription_missing");
    const configuration = host.configuration(subscriptionId),
      dispatch = host.dispatchForSession(sessionId);
    if (
      !configuration ||
      bindingKey(configuration.binding) !== bindingKey(binding) ||
      configuration.profileId !== session.metadata?.agentChatAgentId ||
      binding.signerNpub !== session.metadata?.agentChatBotNpub ||
      configuration.ownerNpub !== session.npub
    )
      throw new AppDataError("fresh_session_binding_changed");
    const source = dispatch.reportingContext.source as VerifiedMessageSource;
    if (
      (body.workspaceId !== undefined &&
        body.workspaceId !== binding.workspaceId) ||
      (body.channelId !== undefined && body.channelId !== source.channelId) ||
      (body.threadId !== undefined && body.threadId !== source.threadId)
    )
      throw new AppDataError("fresh_tool_context_mismatch");
    const signer = appToolRequestSigner(
      deps.broker,
      request.headers.get("authorization") ?? "",
      sessionId,
      binding.signerNpub,
    );
    const runtime = host.toolRuntime(subscriptionId, signer);
    const key =
      typeof body.clientRequestId === "string"
        ? body.clientRequestId
        : `tool:${sessionId}:${sha256(JSON.stringify({ action, body }))}`;
    let toolStarted = false;
    try {
      await runtime.consumer.verifyRetained(source);
      const required = (name: string) => {
        if (typeof body[name] !== "string" || !String(body[name]).trim())
          throw new AppDataError(`fresh_tool_${name}_required`);
        return String(body[name]);
      };
      const mentioned = ["chat_reply", "task_comment", "doc_reply"].includes(
        action,
      )
        ? applyFlightDeckMentions(required("body"), body.mentions)
        : null;
      if (mentioned && "error" in mentioned)
        throw new AppDataError(mentioned.error);
      const authoredBody =
          mentioned && "body" in mentioned ? mentioned.body : "",
        mentions =
          mentioned && "metadata" in mentioned
            ? (mentioned.metadata?.mentions ?? [])
            : [];
      if (
        ["task_comment", "doc_reply"].includes(action) &&
        mentions.some((mention) => mention.type === "agent")
      )
        throw new AppDataError("fresh_comment_agent_execution_unavailable");
      if (action === "context")
        return Response.json({
          ok: true,
          transportProfile: "fresh_app",
          mode: "fresh_app",
          workspace: {
            subscriptionId,
            workspaceId: binding.workspaceId,
            backendBaseUrl: binding.origin,
            sourceAppNpub: binding.appNpub,
          },
          chat: { channelId: source.channelId, threadId: source.threadId },
          routing: { bindingType: "thread", bindingId: source.threadId },
          agent: { npub: binding.signerNpub },
          capabilities: {
            tasks: true,
            documents: true,
            files: true,
            goals: "appGoalV1Files",
            commentAgentExecution: false,
          },
        });
      if (dispatch.terminalStatus)
        throw new AppDataError("fresh_dispatch_terminal");
      await runtime.activity.publish(dispatch, source);
      await runtime.commentary.tool(dispatch, source, key, action, "started");
      toolStarted = true;
      let result: unknown;
      if (action === "thread_read") {
        const rows = await runtime.client.rows("messages", [
          { column: "thread_id", op: "eq", value: source.threadId },
        ]);
        result = {
          messages: rows,
          complete: true,
          has_more: false,
          effective_transcript: false,
          unsupported: [
            "inherited_branch_transcript",
            "attachment_body_hydration",
          ],
        };
      } else if (action === "chat_reply")
        result = await runtime.writer.message({
          key,
          channelId: source.channelId,
          threadId: source.threadId,
          body: authoredBody,
          mentions,
          metadata: {
            source: "autopilot_session",
            session_id: sessionId,
            source_message_ids: [source.messageId],
          },
          authorize: () => runtime.consumer.verifyRetained(source),
        });
      else if (action === "task_get")
        result = { task: await runtime.tasks.read(required("taskId")) };
      else if (action === "task_list")
        result = { tasks: await runtime.tasks.list(source.channelId) };
      else if (action === "task_create")
        result = await runtime.tasks.create({
          key,
          channelId: source.channelId,
          threadId: source.threadId,
          title: required("title"),
          description:
            typeof body.description === "string" ? body.description : undefined,
          state: typeof body.state === "string" ? body.state : undefined,
          priority:
            typeof body.priority === "string" ? body.priority : undefined,
        });
      else if (action === "task_state") {
        const task = await runtime.tasks.read(required("taskId"));
        result = await runtime.tasks.patch(
          String(task.id),
          String(task.row_version),
          { state: required("state") },
          key,
        );
      } else if (action === "task_assign") {
        let assignee: string | null;
        if (body.assigneeNpub === null) assignee = null;
        else if (typeof body.assigneeNpub === "string")
          assignee = body.assigneeNpub;
        else {
          const member = (await runtime.client.authority()).find(
            (actor) => actor.actor_id === required("assigneeActorId"),
          );
          if (!member)
            throw new AppDataError("fresh_tool_assignee_unavailable");
          assignee = String(member.npub);
        }
        result = await runtime.tasks.assign(required("taskId"), assignee, key);
      } else if (action === "task_comment")
        result = await runtime.comments.create(
          "task_comments",
          required("taskId"),
          authoredBody,
          key,
          mentions,
        );
      else if (action === "doc_comments")
        result = {
          comments: await runtime.comments.list(
            "doc_comments",
            required("documentId"),
          ),
          has_more: false,
        };
      else if (action === "doc_reply")
        result = await runtime.comments.create(
          "doc_comments",
          required("documentId"),
          authoredBody,
          key,
          mentions,
          typeof body.commentId === "string" ? body.commentId : undefined,
        );
      else if (action === "task_comments")
        result = {
          comments: await runtime.tasks.comments(required("taskId")),
          has_more: false,
        };
      else if (action === "doc_get") {
        const { doc, bytes } = await runtime.documents.read(
          required("documentId"),
        );
        result = {
          doc,
          body_text: Buffer.from(bytes).toString("utf8"),
          captured_base: {
            row_version: doc.row_version,
            base_version_id: doc.current_version_id,
            base_body_sha256_hex: doc.sha256_hex,
          },
        };
      } else if (action === "doc_create" || action === "doc_update") {
        const id = action === "doc_update" ? required("documentId") : undefined;
        const base = id ? object(body.captured_base) : undefined;
        result = await runtime.documents.save({
          id,
          key,
          channelId: source.channelId,
          title:
            typeof body.title === "string"
              ? body.title
              : id
                ? String((await runtime.client.row("docs", id)).title)
                : required("title"),
          mime: "text/plain",
          bytes: new TextEncoder().encode(
            typeof body.body === "string" ? body.body : "",
          ),
          editorSessionId: uuid(sessionId),
          base: base
            ? {
                rowVersion: String(base.row_version),
                bodySha256: String(base.base_body_sha256_hex),
              }
            : undefined,
        });
      } else if (action === "file_get") {
        const { file, version, bytes } = await runtime.files.read(
          required("fileId"),
          typeof body.versionId === "string" ? body.versionId : undefined,
        );
        result = {
          file,
          version,
          bodyBase64: Buffer.from(bytes).toString("base64"),
        };
      } else if (action === "goal_get")
        result = await runtime.files.goal(required("fileId"));
      else throw new AppDataError(`fresh_tool_unsupported:${action}`);
      await runtime.consumer.verifyRetained(source);
      await runtime.commentary.tool(dispatch, source, key, action, "completed");
      return Response.json({
        ok: true,
        result,
        warnings:
          mentioned && "warnings" in mentioned ? mentioned.warnings : [],
      });
    } catch (error) {
      let commentaryError: string | undefined;
      if (toolStarted) {
        try {
          await runtime.commentary.tool(
            dispatch,
            source,
            key,
            action,
            "failed",
          );
        } catch (failure) {
          commentaryError =
            failure instanceof Error ? failure.message : "commentary_failed";
        }
      }
      return Response.json(
        {
          ok: false,
          commentaryError,
          code: error instanceof Error ? error.message : "fresh_tool_failed",
        },
        { status: error instanceof AppDataError ? error.status || 409 : 409 },
      );
    } finally {
      runtime.close();
    }
  };
}
