import { createHash, randomUUID } from "node:crypto";
import { getPublicKey, nip19, type EventTemplate } from "nostr-tools";
import { CapabilityBroker } from "../signing/capability-broker";
import {
  appDataSigningTarget,
  appDataAuthoritySigningTarget,
} from "../signing/app-data-binding";
import type { AppRuntimeBinding } from "../app-data/client";

/** Actual production broker, synthetic identity vault and session only. Run from the isolated-source harness. */
export function syntheticBrokerSigner(
  key: Uint8Array,
  ownerNpub: string,
  binding: AppRuntimeBinding,
) {
  const botPubkeyHex = getPublicKey(key),
    botNpub = nip19.npubEncode(botPubkeyHex),
    sessionId = randomUUID(),
    profileId = "synthetic-profile";
  const record = {
    id: randomUUID(),
    userNpub: ownerNpub,
    botNpub,
    botPubkeyHex,
    displayName: "Synthetic",
    encryptedToUser: "unused",
    encryptedEscrow: "unused",
    escrowUuid: "unused",
    isActive: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const session: any = {
    id: sessionId,
    npub: ownerNpub,
    status: "running",
    metadata: {
      agentChatAgentId: profileId,
      agentChatBotNpub: botNpub,
      flightdeckWorkspaceId: binding.workspaceId,
    },
  };
  let enabled = true;
  let calls = 0;
  const broker = new CapabilityBroker({
    botKeyStore: {
      getActiveKeyForUser: () => record,
      getActiveKeyForBotNpub: (npub: string) =>
        npub === botNpub ? record : null,
    } as any,
    getSession: (id) => (id === sessionId ? session : null),
    authorizeAppDataBinding: () => enabled,
    keyVault: {
      withKey: async (_record, operation) => {
        const copy = new Uint8Array(key);
        try {
          return await operation(copy);
        } finally {
          copy.fill(0);
        }
      },
    },
  });
  const issued = broker.issueSessionCapability({
    sessionId,
    ownerNpub,
    profileId,
    botNpub,
    workspaceId: binding.workspaceId,
    policy: {
      operations: ["nip98.sign", "nostr.sign"],
      nostr: { kinds: [33358], maxContentBytes: 65536, maxTags: 16 },
      maxCallsPerMinute: 2000,
      appDataBindings: [binding],
      nip98: {
        origins: [binding.origin],
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
        pathPrefixes: [],
        targets: [
          appDataSigningTarget(binding),
          appDataAuthoritySigningTarget(binding),
        ],
        requireBodyHashMethods: ["POST", "PUT", "PATCH", "DELETE"],
      },
    },
  });
  async function call(path: string, body: Record<string, unknown>) {
    calls++;
    const url = new URL("http://synthetic-broker" + path);
    const response = await broker.handle(
      new Request(url.toString(), {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.token}`,
          "content-type": "application/json",
          "x-wingman-capability-nonce": randomUUID(),
        },
        body: JSON.stringify({ sessionId, ...body }),
      }),
      url,
      "POST",
    );
    if (!response?.ok)
      throw new Error(`Synthetic broker refused ${path}: ${response?.status}`);
    return (await response.json()) as any;
  }
  return {
    botNpub,
    signNip98: async (input: {
      url: string;
      method: string;
      body?: unknown;
    }) => {
      const bodyHash =
        input.body === undefined
          ? undefined
          : createHash("sha256")
              .update(
                input.body instanceof Uint8Array
                  ? input.body
                  : String(input.body),
              )
              .digest("hex");
      return (
        await call("/api/mcp/capabilities/nip98", {
          url: input.url,
          method: input.method,
          bodyHash,
        })
      ).token as string;
    },
    signNostrEvent: async (event: EventTemplate) =>
      (await call("/api/mcp/capabilities/nostr-event", { event }))
        .event as Record<string, unknown>,
    revoke: () => {
      enabled = false;
    },
    calls: () => calls,
  };
}
