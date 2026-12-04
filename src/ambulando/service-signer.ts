import { createHash, randomUUID } from "node:crypto";
import type { EventTemplate } from "nostr-tools";
import type {
  CapabilityBroker,
  IssuedSessionCapability,
} from "../signing/capability-broker";
import { appConsumerPolicy } from "../signing/app-consumer-policy";
import type { AppConsumerConfiguration } from "./host-store";

/** Opaque service credential stays in this trusted-host closure. Children receive their own broker capabilities. */
export function appConsumerSigner(
  broker: CapabilityBroker,
  configuration: AppConsumerConfiguration,
  principalId: string,
) {
  let issued: IssuedSessionCapability | null = null;
  let revoked = false;
  const issue = () => {
    broker.revokeSession(principalId);
    issued = broker.issueSessionCapability({
      sessionId: principalId,
      ownerNpub: configuration.ownerNpub,
      profileId: configuration.profileId,
      botNpub: configuration.binding.signerNpub,
      workspaceId: configuration.binding.workspaceId,
      policy: appConsumerPolicy(
        configuration.binding,
        configuration.callsPerMinute,
      ),
    });
  };
  issue();
  async function call(
    path: string,
    body: Record<string, unknown>,
  ): Promise<any> {
    if (revoked)
      throw Object.assign(new Error("App consumer signer revoked"), {
        status: 403,
      });
    if (!issued || Date.parse(issued.expiresAt) - Date.now() < 30_000) issue();
    const url = new URL("http://host-broker" + path);
    const response = await broker.handle(
      new Request(url.toString(), {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued!.token}`,
          "content-type": "application/json",
          "x-wingman-capability-nonce": randomUUID(),
        },
        body: JSON.stringify({ sessionId: principalId, ...body }),
      }),
      url,
      "POST",
    );
    if (!response?.ok) {
      const error = new Error(
        `App consumer broker refused (${response?.status ?? 0})`,
      ) as Error & { status: number };
      error.status = response?.status ?? 0;
      throw error;
    }
    return response.json();
  }
  return {
    botNpub: configuration.binding.signerNpub,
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
      const result = await call("/api/mcp/capabilities/nip98", {
        url: input.url,
        method: input.method,
        bodyHash,
      });
      if (result.signedBy !== configuration.binding.signerNpub)
        throw new Error("App consumer signer changed");
      return result.token as string;
    },
    signNostrEvent: async (event: EventTemplate) =>
      (await call("/api/mcp/capabilities/nostr-event", { event }))
        .event as Record<string, unknown>,
    revoke: () => {
      revoked = true;
      broker.revokeSession(principalId);
      issued = null;
    },
  };
}
