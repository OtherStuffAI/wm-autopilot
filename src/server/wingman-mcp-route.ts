/**
 * `/api/mcp/wingman/*` dispatch after the localhost check: caller identity gate, capability proof for
 * the typed Flight Deck and project-tool routes, then the Wingman MCP handler.
 */
export interface WingmanMcpRouteDeps {
  mcpCallerGate?: (request: Request, url: URL) => Promise<Response | null>;
  capabilityBrokerApiHandler?: (request: Request, url: URL, method: string) => Promise<Response | null>;
  wingmanMcpApiHandler: (request: Request, url: URL, method: any) => Promise<Response | null>;
}

export async function handleWingmanMcpRoute(request: Request, url: URL, method: string, deps: WingmanMcpRouteDeps): Promise<Response> {
  const callerDenied = deps.mcpCallerGate ? await deps.mcpCallerGate(request, url) : null;
  if (callerDenied) return callerDenied;
  if (url.pathname === "/api/mcp/wingman/flightdeck" || url.pathname === "/api/mcp/wingman/project-tool") {
    if (!deps.capabilityBrokerApiHandler) {
      return Response.json({ error: "Capability broker is not configured" }, { status: 503 });
    }
    const body = await request.clone().json().catch(() => ({})) as { sessionId?: unknown };
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (!sessionId) {
      return Response.json({ error: "sessionId is required" }, { status: 400 });
    }
    const identityUrl = new URL("/api/mcp/capabilities/identity", url);
    identityUrl.searchParams.set("sessionId", sessionId);
    const identityRequest = new Request(identityUrl.toString(), {
      method: "GET",
      headers: {
        authorization: request.headers.get("authorization") ?? "",
        "x-wingman-capability-nonce": request.headers.get("x-wingman-capability-nonce") ?? "",
      },
    });
    const identityResponse = await deps.capabilityBrokerApiHandler(identityRequest, identityUrl, "GET");
    if (!identityResponse?.ok) {
      return identityResponse ?? Response.json({ error: "Capability validation failed" }, { status: 403 });
    }
  }
  const response = await deps.wingmanMcpApiHandler(request, url, method);
  return response ?? Response.json({ error: "Not found" }, { status: 404 });
}
