import { expect, test } from "bun:test";
import {
  generateSecretKey,
  getPublicKey,
  nip19,
  verifyEvent,
} from "nostr-tools";
import { createHash } from "node:crypto";
import { sourceFixture } from "./test-fixture";

(process.env.WINGMAN_ISOLATED_RUNTIME_TESTS === "1" ? test : test.skip)(
  "actual broker host principal signs exact data bytes, denies management/channel escape and withdraws on revoke",
  async () => {
    const { CapabilityBroker } = await import("../signing/capability-broker");
    const { AppConsumerPrincipals } = await import("./service-principals");
    const { appConsumerSigner } = await import("./service-signer");
    const { appConsumerPolicy } = await import(
      "../signing/app-consumer-policy"
    );
    const f = sourceFixture(),
      key = generateSecretKey(),
      botPubkeyHex = getPublicKey(key),
      botNpub = nip19.npubEncode(botPubkeyHex),
      ownerNpub = f.directory[0]!.npub;
    const binding = {
      ...f.binding,
      signerNpub: botNpub,
      channelId: f.thread.container_id,
    };
    let enabled = true;
    const config = {
      subscriptionId: f.binding.workspaceId,
      ownerNpub,
      profileId: "profile",
      rosterId: f.thread.id,
      binding,
      enabled: true,
      pollIntervalMs: 30000,
      callsPerMinute: 120,
    };
    const principals = new AppConsumerPrincipals(
      () => ({ ...config, enabled }),
      () => enabled,
    );
    const id = principals.register(config, "codex");
    const record: any = {
      id: "test",
      userNpub: ownerNpub,
      botNpub,
      botPubkeyHex,
      isActive: 1,
    };
    const broker = new CapabilityBroker({
      getSession: (id) => principals.get(id),
      authorizeAppDataBinding: () => enabled,
      botKeyStore: {
        getActiveKeyForUser: () => record,
        getActiveKeyForBotNpub: () => record,
      },
      keyVault: {
        withKey: async (_record, operation) => operation(new Uint8Array(key)),
      },
    });
    const signer = appConsumerSigner(broker, config, id);
    const body = new Uint8Array([0, 255, 128, 10]);
    const url = `${binding.origin}/api/v5/workspaces/${binding.workspaceId}/apps/${binding.appNpub}/tables/private_document_uploads/rows/${f.thread.id}/objects/${f.thread.id}`;
    const auth = await signer.signNip98({ url, method: "PUT", body });
    const event = JSON.parse(Buffer.from(auth.slice(6), "base64").toString());
    expect(verifyEvent(event)).toBe(true);
    expect(event.pubkey).toBe(botPubkeyHex);
    expect(event.tags).toContainEqual(["u", url]);
    expect(event.tags).toContainEqual([
      "payload",
      createHash("sha256").update(body).digest("hex"),
    ]);
    await expect(
      signer.signNip98({
        url: url.split("/tables/")[0] + "/installation",
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow("refused");
    const content = "actual activity content",
      tags = [
        ["protocol", "flightdeck_pg_message_instruction"],
        ["body_sha256", createHash("sha256").update(content).digest("hex")],
        ["workspace_id", binding.workspaceId],
        ["app_npub", binding.appNpub],
        ["channel_id", binding.channelId],
        ["purpose", "ambulando_agent_activity_v1"],
      ];
    expect(
      verifyEvent(
        (await signer.signNostrEvent({
          kind: 33358,
          created_at: Math.floor(Date.now() / 1000),
          content,
          tags,
        })) as any,
      ),
    ).toBe(true);
    await expect(
      signer.signNostrEvent({
        kind: 33358,
        created_at: 1,
        content,
        tags: tags.map((tag) =>
          tag[0] === "channel_id"
            ? ["channel_id", f.message.id as string]
            : tag,
        ),
      }),
    ).rejects.toThrow("refused");
    const issued = broker.issueSessionCapability({
      sessionId: id,
      ownerNpub,
      profileId: "profile",
      botNpub,
      policy: appConsumerPolicy(binding, 120),
    });
    expect(
      broker.resolveBearerSession(
        new Request("http://host", {
          headers: { authorization: `Bearer ${issued.token}` },
        }),
      ),
    ).toBeNull();
    enabled = false;
    await expect(signer.signNip98({ url, method: "GET" })).rejects.toThrow(
      "refused",
    );
    signer.revoke();
    enabled = true;
    await expect(signer.signNip98({ url, method: "GET" })).rejects.toThrow(
      "revoked",
    );
  },
);
