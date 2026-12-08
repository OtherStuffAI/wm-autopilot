import { describe, expect, test } from "bun:test";
import { handleAppData, selectBinding } from "./app-data";
import type { CapabilityClientContext } from "../capability-client";

const binding = { workspaceId: "2e5caefd-dd65-45d2-b747-ee874e8e5fc9", appNpub: "npub1app", origin: "https://tower.example" };

function context(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const ctx: CapabilityClientContext = {
    wingmanUrl: "http://wingman.local", sessionId: "session-1", capabilityToken: "token",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes("/app-data-bindings")) return Response.json({ bindings: [binding] });
      if (url.includes("/capabilities/nip98")) return Response.json({ token: "Nostr signed", signedBy: "npub1bot" });
      return handler(url, init);
    }) as typeof fetch,
  };
  return { ctx, calls };
}

describe("app_data tool", () => {
  test("lists approved bindings", async () => {
    const { ctx } = context(() => new Response("{}"));
    const result = await handleAppData({ action: "bindings" }, ctx);
    expect(result.content[0]!.text).toContain(binding.appNpub);
  });

  test("builds the URL from the approved binding, signs the exact body and sends the manifest header", async () => {
    const { ctx, calls } = context(() => Response.json({ rows: [] }));
    const result = await handleAppData({
      action: "request", manifest_version: "3", method: "POST", path: "/tables/capture_items/query", body: { where: [] },
    }, ctx);
    expect(result.isError).toBeUndefined();
    const sign = calls.find((call) => call.url.includes("/capabilities/nip98"))!;
    const signed = JSON.parse(String(sign.init!.body));
    expect(signed.url).toBe(`https://tower.example/api/v5/workspaces/${binding.workspaceId}/apps/${binding.appNpub}/tables/capture_items/query`);
    expect(signed.bodyHash).toHaveLength(64);
    const sent = calls.at(-1)!;
    expect(sent.url).toBe(signed.url);
    expect(new Headers(sent.init!.headers).get("x-nstack-app-data-manifest-version")).toBe("3");
    expect(sent.init!.body).toBe(JSON.stringify({ where: [] }));
  });

  test.each(["/", "/../authority", "/tables/x/../../batch", "/manifest", "/install", "/tables/Bad/query", "//batch"])(
    "refuses non-data path %s without signing", async (path) => {
      const { ctx, calls } = context(() => Response.json({}));
      const result = await handleAppData({ action: "request", manifest_version: "3", method: "GET", path }, ctx);
      expect(result.isError).toBe(true);
      expect(calls.some((call) => call.url.includes("/capabilities/nip98"))).toBe(false);
    });

  test("refuses when no binding is approved or several are ambiguous", () => {
    expect(() => selectBinding([])).toThrow("no approved");
    expect(() => selectBinding([binding, { ...binding, appNpub: "npub1other" }])).toThrow("pass app_npub");
    expect(selectBinding([binding, { ...binding, appNpub: "npub1other" }], "npub1other").appNpub).toBe("npub1other");
  });
});
