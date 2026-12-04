import { expect, test } from "bun:test";
import { AppConsumerPrincipals } from "./service-principals";
import {
  appConsumerPolicy,
  appConsumerNip98Refusal,
  appConsumerEventRefusal,
} from "../signing/app-consumer-policy";
import { sourceFixture } from "./test-fixture";

test("host service facade binds current enabled profile/configuration and narrows routes/event purposes", () => {
  const f = sourceFixture(),
    binding = { ...f.binding, channelId: f.thread.container_id };
  let enabled = true;
  const configuration = {
    subscriptionId: f.binding.workspaceId,
    ownerNpub: f.binding.signerNpub,
    profileId: "profile",
    rosterId: f.thread.id,
    binding,
    enabled: true,
    pollIntervalMs: 30000,
    callsPerMinute: 120,
  };
  const registry = new AppConsumerPrincipals(
    () => ({ ...configuration, enabled }),
    () => enabled,
  );
  const id = registry.register(configuration, "codex");
  const service = registry.get(id)!;
  expect(service.metadata?.role).toBe("app-consumer-service");
  expect(service.command).toEqual([]);
  const policy = appConsumerPolicy(binding, 120);
  expect(policy.operations).toEqual(["nip98.sign", "nostr.sign"]);
  const metadata = service.metadata as unknown as Record<string, unknown>;
  const base = `${binding.origin}/api/v5/workspaces/${binding.workspaceId}/apps/${binding.appNpub}`;
  expect(
    appConsumerNip98Refusal(metadata, new URL(base + "/sync"), "POST"),
  ).toBeNull();
  expect(
    appConsumerNip98Refusal(metadata, new URL(base + "/installation"), "POST"),
  ).not.toBeNull();
  expect(
    appConsumerNip98Refusal(
      metadata,
      new URL(
        `${binding.origin}/api/v5/workspaces/${binding.workspaceId}/authority-change`,
      ),
      "POST",
    ),
  ).not.toBeNull();
  const tags = [
    ["workspace_id", binding.workspaceId],
    ["app_npub", binding.appNpub],
    ["channel_id", binding.channelId!],
    ["purpose", "ambulando_agent_activity_v1"],
  ];
  expect(appConsumerEventRefusal(metadata, 33358, tags)).toBeNull();
  expect(appConsumerEventRefusal(metadata, 1, tags)).not.toBeNull();
  expect(
    appConsumerEventRefusal(metadata, 33358, [
      ...tags,
      ["purpose", "arbitrary"],
    ]),
  ).not.toBeNull();
  const child = { ...metadata, role: "dispatched-worker" };
  expect(
    appConsumerNip98Refusal(child, new URL(base + "/sync"), "POST"),
  ).toBeNull();
  expect(
    appConsumerNip98Refusal(
      child,
      new URL(base.replace(binding.appNpub, "foreign-app") + "/sync"),
      "POST",
    ),
  ).not.toBeNull();
  expect(
    appConsumerNip98Refusal(
      child,
      new URL("https://host.example/api/sessions"),
      "GET",
    ),
  ).toBeNull();
  expect(
    appConsumerEventRefusal(
      child,
      33358,
      tags.map((tag) =>
        tag[0] === "channel_id" ? ["channel_id", f.message.id as string] : tag,
      ),
    ),
  ).not.toBeNull();
  enabled = false;
  expect(registry.get(id)).toBeNull();
  registry.unregister(configuration.subscriptionId);
  expect(registry.get(id)).toBeNull();
});
