import { createHash } from "node:crypto";
import type { SessionSnapshot } from "../agents/process-manager";
import { writeServerLog } from "../logging/server-logger";
import { E1_EXECUTOR_ALLOWED_ACTIONS, E1_PI_TOOLS } from "../agents/pi-e1/e1-pi-tool-contract.ts";
import { isE1ExecutorSession } from "../agent-chat/workspace-e1-executor";
import { WorkspaceE1NStackClient, type E1TowerContext } from "../agent-chat/workspace-e1-nstack-client";
import type { WorkspaceE1BrokerCustody } from "../signing/workspace-e1-broker-ops";
import {
  WorkspaceE1FlightDeckTools,
  type WorkspaceE1FlightDeckToolHandler,
  type WorkspaceE1ToolCallContext,
} from "./workspace-e1-tools";

/**
 * Per-call gateway from the typed `/api/mcp/wingman/flightdeck` route to the encrypted tool handler.
 *
 * Binds each call to the caller session's own subscription transport, rechecks live authority, and
 * for restricted executor sessions allows only the reviewed read tools with routing taken from the
 * session binding (model-supplied channel/thread/workspace fields are discarded).
 */

export interface WorkspaceE1ToolGatewayDeps {
  custody: WorkspaceE1BrokerCustody;
  /** Only sessions held in the in-memory executor registry may use encrypted tools (never metadata alone). */
  isRegisteredExecutor: (sessionId: string) => boolean;
  getSession: (sessionId: string) => SessionSnapshot | null;
  getRuntimeContext: (subscriptionId: string) => E1TowerContext | null;
  createClient?: (context: E1TowerContext) => WorkspaceE1NStackClient;
  /** Opaque per-call tool audit sink (defaults to the server log). */
  audit?: (entry: E1ToolAuditEntry) => void;
  /** Per-call outcome (action and HTTP status only) for the executor's required-tool proof. */
  recordToolResult?: (sessionId: string, action: string, status: number) => void;
}

/**
 * Non-plaintext evidence that an executor tool call really happened: the action, outcome, how many
 * encrypted records were read, and a digest over their signed revision (M) event ids, which a holder
 * can recompute from NStack rows. No content, no content hash, no key material.
 */
export interface E1ToolAuditEntry {
  sessionId: string;
  /** Durable claim the executor turn belongs to (opaque ids, as stored in workspace-e1.db). */
  execution_id: string | null;
  instruction_uuid: string | null;
  action: string;
  status: number;
  record_count: number;
  records_digest: string | null;
}

/**
 * Canonical records digest: lowercase-hex SHA-256 over the 64-char lowercase-hex signed M event ids,
 * sorted lexicographically (ASCII), joined with "\n" (no trailing newline), UTF-8.
 */
export function digestRecordEventIds(eventIds: readonly string[]): string {
  return createHash("sha256").update([...eventIds].sort().join("\n"), "utf8").digest("hex");
}

function refuse(status: number, code: string, error: string): Response {
  return Response.json({ error, code }, { status });
}

export function createWorkspaceE1ToolGateway(deps: WorkspaceE1ToolGatewayDeps): WorkspaceE1FlightDeckToolHandler {
  return {
    async handleAction(action: string, body: Record<string, unknown>, ctx: WorkspaceE1ToolCallContext): Promise<Response> {
      if (!deps.isRegisteredExecutor(ctx.sessionId)) {
        return refuse(409, "unsupported_crypto_capability", "Encrypted Flight Deck tools are only available to restricted executor sessions");
      }
      const session = deps.getSession(ctx.sessionId);
      const metadata = (session?.metadata ?? {}) as Record<string, unknown>;
      const subscriptionId = typeof metadata.flightdeckSubscriptionId === "string" ? metadata.flightdeckSubscriptionId : "";
      const context = subscriptionId ? deps.getRuntimeContext(subscriptionId) : null;
      if (!session || !context) {
        return refuse(409, "unsupported_crypto_capability", "Encrypted Flight Deck transport is unavailable for this session");
      }
      if (!isE1ExecutorSession(session)) {
        return refuse(409, "unsupported_crypto_capability", "Encrypted Flight Deck tools are only available to restricted executor sessions");
      }
      const tool = E1_PI_TOOLS.find((candidate) => candidate.action === action);
      if (!tool || !E1_EXECUTOR_ALLOWED_ACTIONS.has(action)) {
        return refuse(409, "unsupported_crypto_capability", `Action "${action}" is not available to encrypted executor sessions`);
      }
      const callBody = Object.fromEntries(tool.argumentKeys.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
      // Reads are bound to the originating channel/thread from the executor binding (M3).
      const callCtx = {
        ...ctx,
        channelId: typeof metadata.flightdeckChannelId === "string" ? metadata.flightdeckChannelId : null,
        threadId: typeof metadata.flightdeckThreadId === "string" ? metadata.flightdeckThreadId : null,
        taskId: null,
        documentId: null,
      };
      const client = deps.createClient?.(context) ?? new WorkspaceE1NStackClient(context);
      // Observe which signed revisions the read returned (ids only) for the audit digest.
      const readEventIds: string[] = [];
      const adapter = Object.create(client) as WorkspaceE1NStackClient;
      adapter.listEncryptedMessages = async (input) => {
        const result = await client.listEncryptedMessages(input);
        for (const row of result.messages) {
          const id = row.metadata?.e1?.m_event?.id;
          if (typeof id === "string") readEventIds.push(id);
        }
        return result;
      };
      const tools = new WorkspaceE1FlightDeckTools({
        custody: deps.custody,
        adapter,
        checkLiveAuthority: async ({ workspaceId, botPubkeyHex }) => {
          const state = await client.getEncryptionState(workspaceId);
          return state.mode === "encrypted_active" && state.current_member_pubkeys.includes(botPubkeyHex);
        },
      });
      const response = await tools.handleAction(action, callBody, callCtx);
      const audit = deps.audit ?? ((entry: E1ToolAuditEntry) => writeServerLog("INFO", "[workspace-e1-tool]", entry));
      audit({
        sessionId: ctx.sessionId,
        execution_id: typeof metadata.e1ExecutionId === "string" ? metadata.e1ExecutionId : null,
        instruction_uuid: typeof metadata.e1InstructionUuid === "string" ? metadata.e1InstructionUuid : null,
        action,
        status: response.status,
        record_count: response.ok ? readEventIds.length : 0,
        records_digest: response.ok && readEventIds.length > 0 ? digestRecordEventIds(readEventIds) : null,
      });
      deps.recordToolResult?.(ctx.sessionId, action, response.status);
      return response;
    },
  };
}
