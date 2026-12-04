import { test, expect } from "bun:test";

(process.env.WINGMAN_ISOLATED_RUNTIME_TESTS === "1" ? test : test.skip)(
  "app-consumer owner alias resolves verified auth without rewriting the NIP98 URL or body",
  async () => {
    const { createApiRouteHandler } = await import("./api-routes");
    let resolved = 0,
      handled = 0;
    const raw = '{ "expectedRevision": 2, "operationId": "synthetic" }',
      url = new URL(
        "https://host.example/api/owners/owner/app-consumers/10000000-0000-4000-8000-000000000001",
      );
    const verified = {
      npub: "verified",
      signerNpub: "verified",
      subjectNpub: "verified",
      session: null,
      authMethod: "nip98" as const,
    };
    const handler = createApiRouteHandler({
      resolveWorkspace: () => ({ isAdmin: false }),
      resolveFeatureFlagStateForViewer: () => ({ effectiveState: "off" }),
      resolveNip98AuthContext: async (request: Request, target: URL) => {
        resolved++;
        expect(target.href).toBe(url.href);
        expect(await request.clone().text()).toBe(raw);
        return verified;
      },
      appConsumerRoute: async (
        request: Request,
        target: URL,
        method: string,
        auth: any,
      ) => {
        handled++;
        expect(target.href).toBe(url.href);
        expect(method).toBe("PUT");
        expect(auth).toEqual(verified);
        expect(await request.text()).toBe(raw);
        return Response.json({ ok: true });
      },
      config: { defaultAgent: "codex" },
    } as any);
    const response = await handler(
      new Request(url.toString(), { method: "PUT", body: raw }),
      url,
      "PUT",
      { npub: null, session: null },
    );
    expect(response.status).toBe(200);
    expect(resolved).toBe(1);
    expect(handled).toBe(1);
  },
);
