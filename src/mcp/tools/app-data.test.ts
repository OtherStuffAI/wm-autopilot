import { nip19 } from "nostr-tools";
import { describe, expect, test } from "bun:test";
import { handleAppData, selectBinding } from "./app-data";
import type { CapabilityClientContext } from "../capability-client";

const binding = { workspaceId: "2e5caefd-dd65-45d2-b747-ee874e8e5fc9", appNpub: nip19.npubEncode("12".repeat(32)), origin: "https://tower.example" };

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

  test.each(["/", "/../authority", "/tables/x/../../batch", "/manifest", "/manifests?status=staged", "/install", "/tables/Bad/query", "//batch"])(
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

describe("bound staged_manifests", () => {
  const action = "staged_manifests";
  const snapshot = "a".repeat(64);
  const row = (manifest_version: number) => ({ manifest_version, checksum: "b".repeat(64) });
  const first = { approved_head: 1, all_head: 3, snapshot, staged: [row(2)], next_after_version: 2 };
  const last = { ...first, staged: [row(3)], next_after_version: null };
  const changed = () => Response.json({ code: "manifest_snapshot_changed" }, { status: 409 });

  test("returns verified empty heads and uses the default page size", async () => {
    const empty = { approved_head: 0, all_head: 0, snapshot, staged: [], next_after_version: null };
    const { ctx, calls } = context(() => Response.json(empty));
    const result = await handleAppData({ action }, ctx);
    expect(JSON.parse(result.content[0]!.text)).toEqual(empty);
    expect(calls.at(-1)!.url).toEndWith("/manifests?status=staged&limit=50");
  });

  test("signs every bodyless page and returns one complete inventory", async () => {
    const { ctx, calls } = context(url => Response.json(url.includes("after_version") ? last : first));
    const result = await handleAppData({ action, limit: 1 }, ctx);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ ...last, staged: [row(2), row(3)] });
    const base = `${binding.origin}/api/v5/workspaces/${binding.workspaceId}/apps/${binding.appNpub}/manifests?status=staged&limit=1`;
    expect(calls.filter(c => c.url.includes("/nip98")).map(c => JSON.parse(String(c.init!.body)).url))
      .toEqual([base, base + "&after_version=2&snapshot=" + snapshot]);
    for (const { init } of calls.filter(c => c.url.startsWith(binding.origin))) {
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).has("x-nstack-app-data-manifest-version")).toBe(false);
    }
  });

  test("discards pages on approval and stage, bounds retries", async () => {
    for (const approved_head of [2, 1]) {
      const fresh = { ...last, approved_head, all_head: approved_head === 2 ? 3 : 4, snapshot: "c".repeat(64) };
      const replies = [Response.json(first), changed()];
      for (let v = approved_head + 1; v <= fresh.all_head; v++) {
        replies.push(Response.json({ ...fresh, staged: [row(v)], next_after_version: v === fresh.all_head ? null : v }));
      }
      const { ctx } = context(() => replies.shift()!);
      const result = await handleAppData({ action, limit: 1 }, ctx);
      expect(JSON.parse(result.content[0]!.text)).toEqual({ ...fresh, staged: approved_head === 2 ? [row(3)] : [row(2), row(3), row(4)] });
    }
    let count = 0;
    const { ctx } = context(() => { count++; return changed(); });
    expect((await handleAppData({ action }, ctx)).isError).toBe(true);
    expect(count).toBe(3);
  });

  test("fails closed on malformed, partial, changed or denied continuation", async () => {
    for (const reply of [
      ...[{ snapshot: "c".repeat(64) }, { approved_head: 2 }, { all_head: 4 }, { staged: [] },
        { staged: [row(2)] }, { staged: [{ ...row(3), checksum: "BAD" }] }, { next_after_version: 3 },
        { unexpected: true }].map(change => Response.json({ ...last, ...change })),
      Response.json({ code: "manifest_identity_mismatch" }, { status: 409 }),
      Response.json({}, { status: 403 }), new Response("invalid"),
    ]) {
      let count = 0;
      const { ctx } = context(() => ++count === 1 ? Response.json(first) : reply);
      const result = await handleAppData({ action, limit: 1 }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).not.toContain(row(2).checksum);
      expect(count).toBe(2);
    }
  });

  test("rejects overrides and invalid limits before signing", async () => {
    for (const props of [{ path: "/manifests" }, { method: "POST" }, { body: {} }, { limit: 0 },
      { limit: 101 }, { limit: 1.5 }, { app_npub: "other" }, { manifest_version: "1" }]) {
      const { ctx, calls } = context(() => Response.json({}));
      expect((await handleAppData({ action, ...props }, ctx)).isError).toBe(true);
      expect(calls).toHaveLength(1);
    }
  });
});
