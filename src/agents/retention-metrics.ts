import { writeServerLog } from "../logging/server-logger";

const lastLogged = new Map<string, number>();

/** Aggregate counters only; no session IDs, paths, prompts or tool payloads. */
export function reportRetentionMetrics(source: "transcripts" | "sdk", counters: Record<string, number>): void {
  const now = Date.now();
  if (now - (lastLogged.get(source) ?? 0) < 60_000) return;
  lastLogged.set(source, now);
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  writeServerLog("INFO", "[retention]", { source, ...counters, rss, heapUsed, external, arrayBuffers });
}
