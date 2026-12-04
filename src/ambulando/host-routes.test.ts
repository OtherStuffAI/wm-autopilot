import { expect, test } from "bun:test";
import {
  AppConsumerConfigurationStore,
  type AppConsumerConfiguration,
} from "./host-store";
import { handleAppConsumerRoute, allowsConsumer } from "./host-routes";
import { sourceFixture } from "./test-fixture";
import type { AppConsumerHost } from "./host";
import type { WorkspaceDelegationRecord } from "../storage/workspace-delegation-store";

function fixture() {
  const f = sourceFixture(),
    store = new AppConsumerConfigurationStore(":memory:");
  const value: AppConsumerConfiguration = {
    subscriptionId: crypto.randomUUID(),
    ownerNpub: f.directory[0]!.npub!,
    profileId: "profile",
    rosterId: crypto.randomUUID(),
    binding: { ...f.binding, channelId: f.channel.id },
    enabled: false,
    pollIntervalMs: 30000,
    callsPerMinute: 120,
  };
  const host = {
    status: () => ({
      enabled: store.get(value.subscriptionId)?.enabled ?? false,
    }),
    configure: (v: AppConsumerConfiguration, _owner: string, cas: any) =>
      store.saveCas(v, cas.expectedRevision, cas.operationId, cas.payload),
    targets: () => ({}),
  } as unknown as AppConsumerHost;
  const delegate = {
    resourceFilters: {
      agentIds: ["profile"],
      workspaceIds: [value.binding.workspaceId],
      appIds: [value.binding.appNpub],
      pathPrefixes: ["/synthetic"],
    },
  } as WorkspaceDelegationRecord;
  let active = true;
  const access = {
    delegation: (_o: string, _s: string, scope?: string) =>
      active && ["sessions:read", "sessions:manage"].includes(scope ?? "")
        ? delegate
        : null,
    directory: () => "/synthetic/profile",
    enrollment: {} as any,
  };
  const request = async (auth: any, method: string, body?: unknown) => {
    const url = new URL(
      `https://host.example/api/owners/${value.ownerNpub}/app-consumers/${value.subscriptionId}`,
    );
    return (await handleAppConsumerRoute(
      new Request(url, {
        method,
        body: body ? JSON.stringify(body) : undefined,
      }),
      url,
      method,
      auth,
      host,
      store,
      access,
    ))!;
  };
  return {
    f,
    store,
    value,
    delegate,
    request,
    revoke: () => {
      active = false;
    },
  };
}
test("owner-space config CAS preserves disable across frozen enable replay and rejects unapproved delegated changes", async () => {
  const f = fixture();
  try {
    const owner = { npub: f.value.ownerNpub },
      delegate = { npub: f.value.binding.signerNpub };
    const initial = {
      configuration: f.value,
      workspaceOwnerNpub: f.value.ownerNpub,
      expectedRevision: 0,
      operationId: crypto.randomUUID(),
    };
    expect((await f.request(delegate, "PUT", initial)).status).toBe(403);
    expect((await f.request(owner, "PUT", initial)).status).toBe(202);
    const enable = {
      ...initial,
      configuration: { ...f.value, enabled: true },
      expectedRevision: 1,
      operationId: crypto.randomUUID(),
    };
    expect((await f.request(delegate, "PUT", enable)).status).toBe(202);
    const disable = {
      ...initial,
      expectedRevision: 2,
      operationId: crypto.randomUUID(),
    };
    expect((await f.request(owner, "PUT", disable)).status).toBe(202);
    const replay = await f.request(delegate, "PUT", enable);
    expect(replay.status).toBe(202);
    expect((await replay.json()).configuration.enabled).toBe(false);
    expect(f.store.revision(f.value.subscriptionId)).toBe(3);
    expect(
      (
        await f.request(delegate, "PUT", {
          ...enable,
          operationId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await f.request(delegate, "PUT", {
          ...enable,
          configuration: { ...enable.configuration, callsPerMinute: 600 },
        })
      ).status,
    ).toBe(403);
    f.revoke();
    expect((await f.request(delegate, "GET")).status).toBe(403);
    expect(
      (
        await f.request(
          { npub: f.value.ownerNpub, capabilitySessionId: "child" },
          "GET",
        )
      ).status,
    ).toBe(403);
  } finally {
    f.store.close();
  }
});
test("delegation resource dimensions are conjunctive and unsupported scope cannot masquerade as channel", () => {
  const f = fixture();
  try {
    expect(allowsConsumer(f.delegate, f.value, "/synthetic/profile")).toBe(
      true,
    );
    expect(
      allowsConsumer(
        f.delegate,
        { ...f.value, profileId: "other" },
        "/synthetic/profile",
      ),
    ).toBe(false);
    expect(allowsConsumer(f.delegate, f.value, "/synthetic-other")).toBe(false);
    expect(
      allowsConsumer(
        {
          ...f.delegate,
          resourceFilters: { scopeIds: [f.value.binding.channelId!] },
        },
        f.value,
        "/synthetic/profile",
      ),
    ).toBe(false);
  } finally {
    f.store.close();
  }
});
