import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip19,
} from "nostr-tools";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  AppDataClient,
  type AppRuntimeBinding,
  type JsonRecord,
} from "../app-data/client";
import { AmbulandoConsumerStore } from "./consumer-store";
import { AmbulandoWriter, rowOperation } from "./writer";

/** Opt-in test fixture only: real core/Postgres API; all participants, configuration and local stores disposable. */
export async function coreTestFixture() {
  const script = process.env.AMBULANDO_CORE_FIXTURE_SCRIPT;
  const schemaPath = process.env.AMBULANDO_CORE_SCHEMA_PATH;
  if (
    !script ||
    !schemaPath ||
    !script.includes("fresh-autopilot-fixture/fixture.ts")
  )
    throw new Error(
      "Dedicated fresh-autopilot fixture and exact schema required",
    );
  const lock = join(dirname(script), ".autopilot-test-lock");
  try {
    await mkdir(lock);
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST")
      throw new Error(
        "Dedicated core fixture is in use; run acceptance sequentially",
      );
    throw error;
  }
  await Bun.write(
    join(lock, "owner.json"),
    JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
  );
  const ownerKey = generateSecretKey();
  const botKey = generateSecretKey();
  const otherKey = generateSecretKey();
  const npubFor = (key: Uint8Array) => nip19.npubEncode(getPublicKey(key));
  const ownerNpub = npubFor(ownerKey);
  const botNpub = npubFor(botKey);
  const otherNpub = npubFor(otherKey);
  const root = await mkdtemp(join(tmpdir(), "autopilot-core-"));
  // No inherited provider credentials, production DB/config paths or active session environment.
  const child = Bun.spawn([process.execPath, script, "start"], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      OWNER_NPUB: ownerNpub,
      ...(process.env.AMBULANDO_CORE_TEST_OBJECTS === "1"
        ? { FRESH_CORE_FIXTURE_OBJECTS: "1" }
        : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let ready: any;
  let raw = "";
  const reader = child.stdout.getReader();
  const timeout = setTimeout(() => child.kill("SIGTERM"), 90_000);
  const stores: AmbulandoConsumerStore[] = [];
  const stop = async () => {
    clearTimeout(timeout);
    for (const store of stores) store.close();
    child.kill("SIGTERM");
    await child.exited;
    const cleanup = Bun.spawn([process.execPath, script, "stop"], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await cleanup.exited) !== 0)
      throw new Error("Owned fixture cleanup failed");
    await rm(root, { recursive: true, force: true });
    await rm(lock, { recursive: true });
  };
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        const detail = await new Response(child.stderr).text();
        const error =
          `exit ${await child.exited} signal ${child.signalCode}: ` +
          (detail
            .split("\n")
            .find((line) => /^(?:error|Error):/.test(line.trim())) ??
            detail.slice(-800) ??
            "no error code");
        throw new Error(
          "Owned core fixture exited before ready: " +
            error
              .replace(/postgres(?:ql)?:\/\/[^\s]+/g, "[private-db-url]")
              .slice(0, 240),
        );
      }
      raw += new TextDecoder().decode(chunk.value);
      const lines = raw.split("\n");
      for (const line of lines.slice(0, -1)) {
        try {
          const value = JSON.parse(line);
          if (value.signing_origin && value.port) ready = value;
        } catch {}
      }
      raw = lines.at(-1)!;
      if (ready) break;
    }
    clearTimeout(timeout);
    const origin = "https://fresh.example";
    const wire = `http://127.0.0.1:${ready.port}`;
    const signer = (key: Uint8Array) => ({
      botNpub: npubFor(key),
      signNip98: async (input: {
        url: string;
        method: string;
        body?: unknown;
      }) => {
        const tags = [
          ["u", input.url],
          ["method", input.method],
        ];
        if (input.body !== undefined)
          tags.push([
            "payload",
            createHash("sha256").update(String(input.body)).digest("hex"),
          ]);
        return (
          "Nostr " +
          Buffer.from(
            JSON.stringify(
              finalizeEvent(
                {
                  kind: 27235,
                  created_at: Math.floor(Date.now() / 1000),
                  tags,
                  content: "",
                },
                key,
              ),
            ),
          ).toString("base64")
        );
      },
    });
    const socketFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(String(input));
      return fetch(wire + url.pathname + url.search, init);
    }) as typeof fetch;
    async function setup(path: string, body?: JsonRecord, method = "POST") {
      const bytes = body === undefined ? undefined : JSON.stringify(body);
      const response = await socketFetch(origin + path, {
        method,
        redirect: "error",
        headers: {
          authorization: await signer(ownerKey).signNip98({
            url: origin + path,
            method,
            body: bytes,
          }),
          "content-type": "application/json",
        },
        body: bytes,
      });
      const result = (await response.json()) as any;
      if (!response.ok)
        throw new Error(
          `Synthetic setup ${path}: ${response.status} ${result.code}`,
        );
      return result;
    }
    const workspaceId = randomUUID();
    await setup("/api/v5/workspaces", {
      workspace_id: workspaceId,
      name: "Autopilot isolated acceptance",
    });
    const bundle = await Bun.file(schemaPath).json();
    const manifest = bundle.manifest;
    const appNpub = manifest.app_npub ?? npubFor(generateSecretKey());
    const base = `/api/v5/workspaces/${workspaceId}`;
    const installation = `${base}/apps/${appNpub}/installation`;
    const preview = await setup(installation + "/preview", { manifest });
    await setup(installation, {
      manifest,
      manifest_sha256: preview.manifest_sha256,
      expected_version: 0,
      expected_sha256: null,
    });
    const authority = await setup(base + "/authority", undefined, "GET");
    await setup(base + "/authority-change", {
      expected_revision: authority.revision,
      client_mutation_id: randomUUID(),
      ops: [
        { kind: "add_member", npub: botNpub, actor_kind: "agent" },
        { kind: "add_member", npub: otherNpub, actor_kind: "agent" },
      ],
    });
    const connectionId = randomUUID();
    const binding: AppRuntimeBinding = {
      profile: "fresh_app",
      origin,
      serviceNpub: ready.service_npub,
      connectionId,
      workspaceId,
      appNpub,
      signerNpub: ownerNpub,
      manifestVersion: String(manifest.version),
      manifestSha256: preview.manifest_sha256,
    };
    function client(key: Uint8Array) {
      const bound = { ...binding, signerNpub: npubFor(key) };
      return new AppDataClient(bound, signer(key), () => bound, socketFetch);
    }
    function store() {
      const value = new AmbulandoConsumerStore(
        join(root, randomUUID() + ".sqlite"),
      );
      stores.push(value);
      return value;
    }
    const owner = client(ownerKey);
    const bot = client(botKey);
    const other = client(otherKey);
    const ownerStore = store();
    const writer = new AmbulandoWriter(owner, ownerStore, async (event) =>
      finalizeEvent(event, ownerKey),
    );
    const channelId = randomUUID();
    await writer.transaction("channel", {}, async () => [
      {
        kind: "resource_create",
        resource_id: channelId,
        parent_resource_id: null,
        inherit_permissions: [],
      },
      rowOperation(
        "channels",
        channelId,
        { name: "Synthetic", kind: "channel", metadata_json: "{}" },
        channelId,
      ),
    ]);
    const graph = await owner.request("GET", "/resources/graph");
    const resource = (graph.resources as any[]).find(
      (row) => row.id === channelId,
    );
    await writer.transaction("grant", {}, async () => [
      {
        kind: "resource_grants",
        resource_id: channelId,
        expected_revision: resource.revision,
        grants: [
          {
            principal_type: "workspace",
            principal_id: workspaceId,
            read: true,
            write: true,
            manage: false,
          },
        ],
      },
    ]);
    return {
      fetchImpl: socketFetch,
      root,
      owner,
      bot,
      other,
      writer,
      ownerKey,
      botKey,
      otherKey,
      ownerNpub,
      botNpub,
      otherNpub,
      channelId,
      binding,
      store,
      stop,
      setup,
      base,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
