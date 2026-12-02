import type { SessionSnapshot } from "../agents/process-manager";

/**
 * Enforceable runtime security policy for encrypted workspace sessions (ENC-04/09, Opus F8).
 *
 * Custody isolation metadata alone is NOT a security boundary: when running in-process under
 * the same OS UID (`processIsolated === false`, i.e. `strongShellIsolationSupported: false`),
 * an unrestricted shell or generic filesystem/memory/archive tool could read protected state
 * files or persist decrypted plaintext outside bounded active model memory.
 *
 * Therefore, for encrypted workspace sessions without separate UID/process isolation:
 * - Generic shell/PTY execution and unsafe tools MUST be actively denied (403/409).
 * - Only reviewed encrypted-pilot typed Flight Deck actions are permitted.
 * - Plaintext durable stores (session archives, memories, artifact caches, logs) are disabled.
 */

export const ENCRYPTED_PILOT_ALLOWED_FLIGHTDECK_ACTIONS = new Set<string>([
  "context",
  "thread_read",
  "chat_reply",
  "task_create",
  "task_state",
  "task_get",
  "doc_create",
  "doc_get",
  "doc_update",
]);

export const ENCRYPTED_PILOT_UNSUPPORTED_FLIGHTDECK_ACTIONS = new Set<string>([
  "file_upload",
  "task_comment",
  "task_comments",
  "doc_comments",
  "doc_reply",
  "daily_scope_get",
  "daily_scope_upsert",
  "transport_prepare",
  "transport_request",
  "record_sync_request",
]);

export const ENCRYPTED_SESSION_BLOCKED_WINGMAN_PATHS = new Set<string>([
  "/api/mcp/wingman/memory",
  "/api/mcp/wingman/memory/save",
  "/api/mcp/wingman/memory/search",
  "/api/mcp/wingman/memory/delete",
  "/api/mcp/wingman/logs",
  "/api/mcp/wingman/sessions",
  "/api/mcp/wingman/sessions/stop",
  "/api/mcp/wingman/apps",
  "/api/mcp/wingman/apps/action",
  "/api/mcp/wingman/caprover/apps",
  "/api/mcp/wingman/caprover/deploy",
  "/api/mcp/wingman/artifact/pin",
  "/api/mcp/wingman/images/generate",
  "/api/mcp/wingman/project-tool",
  "/api/mcp/wingman/git/push",
  "/api/mcp/wingman/git/status",
  "/api/mcp/wingman/git/branch",
  "/api/mcp/wingman/git/worktree",
  "/api/mcp/wingman/git/merge",
]);

export interface EncryptedSessionPolicyDecision {
  allowed: boolean;
  status: number;
  code: string;
  reason: string;
}

export function isEncryptedWorkspaceSession(
  session: Pick<SessionSnapshot, "metadata"> | null | undefined,
  hasEncryptedWorkspace?: (workspaceId: string) => boolean,
): boolean {
  const metadata = session?.metadata as Record<string, unknown> | undefined;
  if (!metadata) return false;
  if (metadata.encryptedWorkspace === true || metadata.workspaceEncryptionMode === "encrypted_active" || metadata.workspaceEncryptionMode === "encrypted_paused") {
    return true;
  }
  const workspaceId = typeof metadata.flightdeckWorkspaceId === "string" ? metadata.flightdeckWorkspaceId.trim() : "";
  if (workspaceId && hasEncryptedWorkspace?.(workspaceId)) {
    return true;
  }
  return false;
}

/**
 * Enforces Opus F8 shell/tool boundary: when `strongShellIsolationSupported === false`
 * (same-UID custody), generic shell execution is explicitly DENIED for encrypted sessions.
 */
export function evaluateEncryptedShellAccess(input: {
  encryptedWorkspace: boolean;
  processIsolated: boolean;
  shellRequested: boolean;
}): EncryptedSessionPolicyDecision {
  if (!input.encryptedWorkspace) {
    return { allowed: true, status: 200, code: "ok", reason: "standard_workspace" };
  }
  if (input.shellRequested && !input.processIsolated) {
    return {
      allowed: false,
      status: 403,
      code: "encrypted_shell_isolation_required",
      reason: "Generic shell/terminal execution is denied for encrypted workspace sessions while strongShellIsolationSupported is false (same-UID custody boundary)",
    };
  }
  return { allowed: true, status: 200, code: "ok", reason: "isolated_or_no_shell" };
}

/**
 * Enforces Flight Deck MCP action allowlist for encrypted workspaces:
 * - Pilot-supported actions (`message`, `task`, `document`) proceed through encrypted typed tools.
 * - Unsupported actions/families (`file_upload`, `context_tree_*`, `daily_scope_*`, comments, raw transport)
 *   fail closed with `409 unsupported_crypto_capability` (never falling back to plaintext).
 */
export function evaluateEncryptedFlightDeckAction(input: {
  encryptedWorkspace: boolean;
  action: string;
}): EncryptedSessionPolicyDecision {
  if (!input.encryptedWorkspace) {
    return { allowed: true, status: 200, code: "ok", reason: "standard_workspace" };
  }
  if (ENCRYPTED_PILOT_ALLOWED_FLIGHTDECK_ACTIONS.has(input.action)) {
    return { allowed: true, status: 200, code: "ok", reason: "pilot_encrypted_action" };
  }
  if (input.action.startsWith("context_tree_") || ENCRYPTED_PILOT_UNSUPPORTED_FLIGHTDECK_ACTIONS.has(input.action)) {
    return {
      allowed: false,
      status: 409,
      code: "unsupported_crypto_capability",
      reason: `Flight Deck action "${input.action}" is not supported for encrypted workspaces in this local pilot`,
    };
  }
  return {
    allowed: false,
    status: 409,
    code: "unsupported_crypto_capability",
    reason: `Unknown Flight Deck action "${input.action}" is blocked fail-closed in encrypted workspaces`,
  };
}

/**
 * Enforces unsafe/plaintext-leaking Wingman MCP HTTP endpoints for encrypted sessions
 * when same-UID custody (`processIsolated === false`) or durable plaintext persistence applies.
 */
export function evaluateEncryptedWingmanMcpRoute(input: {
  encryptedWorkspace: boolean;
  processIsolated: boolean;
  pathname: string;
}): EncryptedSessionPolicyDecision {
  if (!input.encryptedWorkspace) {
    return { allowed: true, status: 200, code: "ok", reason: "standard_workspace" };
  }
  if (input.pathname === "/api/mcp/wingman/flightdeck") {
    return { allowed: true, status: 200, code: "ok", reason: "typed_flightdeck_route" };
  }
  if (ENCRYPTED_SESSION_BLOCKED_WINGMAN_PATHS.has(input.pathname) || !input.processIsolated) {
    return {
      allowed: false,
      status: 403,
      code: "encrypted_tool_policy_denied",
      reason: `Endpoint ${input.pathname} is denied for encrypted workspace sessions (prevents same-UID custody bypass or plaintext durable persistence)`,
    };
  }
  return { allowed: true, status: 200, code: "ok", reason: "allowed" };
}

/**
 * Disables durable plaintext persistence stores (session archive, memory, artifact cache,
 * plaintext prompt queue, plaintext dispatch logs) for encrypted workspace sessions.
 */
export function shouldPersistPlaintextForSession(
  session: Pick<SessionSnapshot, "metadata"> | null | undefined,
  hasEncryptedWorkspace?: (workspaceId: string) => boolean,
): boolean {
  return !isEncryptedWorkspaceSession(session, hasEncryptedWorkspace);
}

/**
 * Redacts raw keys, base64url blobs, nstack keybags, and caller-supplied secrets from
 * error strings and audit messages so custody errors never leak private bytes.
 */
export function redactEncryptedErrorText(message: string, sensitiveFragments: readonly string[] = []): string {
  let out = message;
  for (const fragment of sensitiveFragments) {
    if (fragment && fragment.length >= 4) {
      out = out.split(fragment).join("[REDACTED]");
    }
  }
  // Redact long hex strings (32+ bytes / 64+ hex chars that may be keys/secrets)
  out = out.replace(/\b[0-9a-fA-F]{64,}\b/g, "[REDACTED_HEX]");
  // Redact long base64/base64url strings (40+ chars) that may carry wrapped keys or ciphertext blobs
  out = out.replace(/[A-Za-z0-9+/_=-]{44,}/g, "[REDACTED_BLOB]");
  // Redact explicit nstack-key-bag JSON segments
  out = out.replace(/\["nstack-key-bag"[^\]]*\]/gi, "[REDACTED_KEYBAG]");
  return out;
}
