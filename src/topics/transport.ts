import { buildBotCryptoAuthHeader, resolveCapabilityBrokerUrl } from "../../clis/lib/auth";

export type Json = Record<string, any>;

export class TopicsRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? `${status} ${code}`.trim());
  }
}

export interface TopicsTransport {
  /** Signed JSON request against the Tower origin; paths are absolute (`/api/...`). */
  request(method: string, path: string, body?: Json, headers?: Record<string, string>): Promise<Json>;
}

export interface BrokerTransportOptions {
  origin: string;
  fetchImpl?: typeof fetch;
  /** Minimum gap between signed requests; the broker rate limits signing. */
  minIntervalMs?: number;
  signer?: (url: string, method: string, body?: Json) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Signs every request through the session capability broker; no key material is ever read here. */
export function createBrokerTransport(options: BrokerTransportOptions): TopicsTransport {
  const origin = options.origin.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const minInterval = options.minIntervalMs ?? 250;
  const sleep = options.sleep ?? wait;
  const sign = options.signer ?? ((url, method, body) => buildBotCryptoAuthHeader(resolveCapabilityBrokerUrl(), url, method, body));
  let next = 0;
  let chain: Promise<void> = Promise.resolve();
  const pace = async () => {
    const turn = chain.then(async () => {
      const delay = Math.max(0, next - Date.now());
      if (delay) await sleep(delay);
      next = Date.now() + minInterval;
    });
    chain = turn.catch(() => undefined);
    await turn;
  };
  return {
    async request(method, path, body, headers = {}) {
      for (let attempt = 0; ; attempt++) {
        await pace();
        const url = `${origin}${path}`;
        const authorization = await sign(url, method, body);
        const response = await fetchImpl(url, {
          method,
          redirect: "error",
          headers: { authorization, accept: "application/json", ...headers, ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        let parsed: Json | null = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
        if (response.ok) return parsed ?? {};
        if (response.status === 429 && attempt < 4) {
          await sleep(Math.min(30_000, Number(response.headers.get("retry-after") ?? 2) * 1000 || 2000));
          continue;
        }
        const code = String(parsed?.code ?? parsed?.error?.code ?? parsed?.error ?? "");
        throw new TopicsRequestError(response.status, code);
      }
    },
  };
}
