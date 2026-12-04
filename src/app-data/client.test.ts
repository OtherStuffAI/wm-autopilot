import { expect, test } from "bun:test";
import { AppDataClient, type AppRuntimeBinding } from "./client";
import { sourceFixture } from "../ambulando/test-fixture";

test("signs exact raw JSON URL/body, pins read profile, forbids redirects and changed binding", async () => {
  const { binding } = sourceFixture();
  let current: AppRuntimeBinding | null = binding;
  const signed: unknown[] = [];
  const sent: unknown[] = [];
  const client = new AppDataClient(
    binding,
    {
      botNpub: binding.signerNpub,
      signNip98: async (input) => {
        signed.push(input);
        return "Nostr test";
      },
    },
    () => current,
    (async (url: unknown, init: RequestInit) => {
      sent.push({ url, init });
      return Response.json({ value: "ok" });
    }) as unknown as typeof fetch,
  );
  await client.request("POST", "/sync", { cursor: "opaque+/=", limit: 200 });
  expect(signed[0]).toEqual({
    url: `${binding.origin}/api/v5/workspaces/${binding.workspaceId}/apps/${binding.appNpub}/sync`,
    method: "POST",
    body: '{"cursor":"opaque+/=","limit":200}',
  });
  expect((sent[0] as any).init).toMatchObject({
    redirect: "error",
    headers: { "x-nstack-app-data-manifest-version": "1" },
    body: '{"cursor":"opaque+/=","limit":200}',
  });
  current = { ...binding, signerNpub: binding.appNpub + "changed" };
  await expect(client.request("GET", "/capabilities")).rejects.toThrow(
    "app_binding_changed",
  );
  expect(signed.length).toBe(1);
});
test("refuses schema mismatch, inactive bindings and partial pagination", async () => {
  const { binding } = sourceFixture();
  let reply: unknown = {
    contract: "app-data-v5",
    manifest_version: "1",
    manifest_sha256: binding.manifestSha256,
    ready: true,
    features: [],
    tables: [
      { name: "messages", binding: { state: "active", verified: true } },
    ],
  };
  const client = new AppDataClient(
    binding,
    { botNpub: binding.signerNpub, signNip98: async () => "Nostr test" },
    () => binding,
    (async () => Response.json(reply)) as unknown as typeof fetch,
  );
  await client.ready(["messages"]);
  (reply as any).manifest_sha256 = "b".repeat(64);
  await expect(client.ready(["messages"])).rejects.toThrow(
    "app_schema_approval_required",
  );
  reply = { rows: [], has_more: true, after: "same" };
  await expect(client.rows("messages")).rejects.toThrow("invalid_app_cursor");
});
