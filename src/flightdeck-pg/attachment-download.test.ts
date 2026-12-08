import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FlightDeckPgClient } from "./client";

function fixture(attachments: unknown[], workspace = "workspace") {
  const requests: string[] = [];
  const client = new FlightDeckPgClient({ towerUrl: "https://tower.example", wingmanUrl: "", appNpub: "app",
    botIdentity: { botNpub: "bot", botPubkeyHex: "pubkey", signNip98: async () => "Nostr test",
      signNostrEvent: async () => { throw new Error("Unexpected signing"); },
      towerTransport: { prepare: async url => url, fetch: async url => {
        const path = new URL(url).pathname; requests.push(path);
        if (path.endsWith("/messages/message")) return Response.json({ message: { id: "message", workspace_id: workspace, attachments } });
        if (path === "/api/v4/storage/object/content") return new Response("image-bytes", { headers: { "content-type": "image/png" } });
        throw new Error(`Unexpected request ${path}`);
      } },
    },
  });
  return { client, requests };
}

test("attachment download verifies provenance, authenticates content and refuses overwrite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ambulando-attachment-"));
  try {
    const { client, requests } = fixture([{ storage_object_id: "object" }]);
    const path = join(directory, "image.png");
    const result = await client.downloadAttachment("workspace", "message", "object", path);
    expect(result.contentType).toBe("image/png");
    expect(await readFile(path, "utf8")).toBe("image-bytes");
    expect(requests).toEqual(["/api/v4/flightdeck-pg/workspaces/workspace/messages/message", "/api/v4/storage/object/content"]);
    await expect(client.downloadAttachment("workspace", "message", "object", path)).rejects.toThrow("EEXIST");
    expect(await readFile(path, "utf8")).toBe("image-bytes");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("foreign workspace and unattached object fail before requesting content", async () => {
  for (const f of [fixture([], "workspace"), fixture([{ storage_object_id: "object" }], "foreign")]) {
    await expect(f.client.downloadAttachment("workspace", "message", "object", "/unused")).rejects.toThrow();
    expect(f.requests).toHaveLength(1);
  }
});

test("integrity mismatch never writes output", async () => {
  const f = fixture([{ storage_object_id: "object", sha256_hex: "0".repeat(64) }]);
  await expect(f.client.downloadAttachment("workspace", "message", "object", "/unused")).rejects.toThrow("SHA-256");
});
