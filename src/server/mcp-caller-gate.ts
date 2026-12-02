/**
 * Caller identity for `/api/mcp/wingman/*` (ENC-04 F4).
 *
 * A presented session capability is the authoritative caller identity: any request-supplied
 * sessionId must match it. Encrypted executor sessions can only be named by their own capability
 * and may only use the typed Flight Deck route, so no unauthenticated local caller (or another
 * session) can read, steer or act as them. Runs before any route handler touches data.
 */

export interface McpCallerGateDeps {
  resolveBearerSession: (request: Request) => { sessionId: string } | null;
  isExecutorSession: (sessionId: string) => boolean;
}

const SESSION_REFERENCE_KEYS = ["sessionId", "targetSessionId", "target_session_id", "id"] as const;
const TYPED_FLIGHTDECK_ROUTE = "/api/mcp/wingman/flightdeck";

function deny(status: number, code: string, error: string): Response {
  return Response.json({ error, code }, { status });
}

async function readSessionReferences(request: Request, url: URL): Promise<{ claimed: string | null; references: string[] }> {
  const references: string[] = [];
  for (const key of SESSION_REFERENCE_KEYS) {
    const value = url.searchParams.get(key)?.trim();
    if (value) references.push(value);
  }
  let claimed = url.searchParams.get("sessionId")?.trim() || null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const body = await request.clone().json().catch(() => null) as Record<string, unknown> | null;
    if (body && typeof body === "object") {
      for (const key of SESSION_REFERENCE_KEYS) {
        const value = body[key];
        if (typeof value === "string" && value.trim()) references.push(value.trim());
      }
      if (!claimed && typeof body.sessionId === "string" && body.sessionId.trim()) claimed = body.sessionId.trim();
    }
  }
  return { claimed, references };
}

export async function gateMcpCaller(request: Request, url: URL, deps: McpCallerGateDeps): Promise<Response | null> {
  const bound = deps.resolveBearerSession(request);
  const { claimed, references } = await readSessionReferences(request, url);
  if (bound && claimed && claimed !== bound.sessionId) {
    return deny(403, "mcp_session_mismatch", "Request session does not match the presented session capability");
  }
  for (const reference of references) {
    if (deps.isExecutorSession(reference) && bound?.sessionId !== reference) {
      return deny(403, "encrypted_executor_identity_required", "Encrypted executor sessions are only reachable with their own capability");
    }
  }
  if (bound && deps.isExecutorSession(bound.sessionId) && url.pathname !== TYPED_FLIGHTDECK_ROUTE) {
    return deny(403, "encrypted_tool_policy_denied", "Encrypted executor sessions may only use typed Flight Deck actions");
  }
  return null;
}
