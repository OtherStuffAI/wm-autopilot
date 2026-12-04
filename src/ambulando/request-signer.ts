import { createHash, randomUUID } from "node:crypto";
import type { EventTemplate } from "nostr-tools";
import type { CapabilityBroker } from "../signing/capability-broker";

/** Each tool request retains the authenticated CHILD capability; never borrows the watcher principal. */
export function appToolRequestSigner(
  broker: CapabilityBroker,
  authorization: string,
  sessionId: string,
  botNpub: string,
) {
  if (!authorization.startsWith("Bearer "))
    throw new Error("Fresh tools require their own session capability");
  async function call(
    path: string,
    body: Record<string, unknown>,
  ): Promise<any> {
    const url = new URL("http://host-broker" + path);
    const response = await broker.handle(
      new Request(url.toString(), {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/json",
          "x-wingman-capability-nonce": randomUUID(),
        },
        body: JSON.stringify({ sessionId, ...body }),
      }),
      url,
      "POST",
    );
    if (!response?.ok)
      throw Object.assign(new Error("Fresh tool capability refused"), {
        status: response?.status ?? 403,
      });
    return response.json();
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
      const result = await call("/api/mcp/capabilities/nip98", {
        url: input.url,
        method: input.method,
        bodyHash,
      });
      if (result.signedBy !== botNpub)
        throw new Error("Fresh tool signer changed");
      return result.token as string;
    },
    signNostrEvent: async (event: EventTemplate) =>
      (await call("/api/mcp/capabilities/nostr-event", { event }))
        .event as Record<string, unknown>,
  };
}
