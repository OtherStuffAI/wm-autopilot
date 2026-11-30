import { reportRetentionMetrics } from "./retention-metrics";
import { RetainedCache } from "./retained-cache";
import type { ReplaceMessageInput } from "../storage/message-store";
import { stat } from "node:fs/promises";
import { CodexMessageImporter } from "./codex-message-importer";
import { extractCodexTurnError, extractEventMessage, isInjectedAgentContext } from "./codex-message-records";
import { readCodexJsonlRecords } from "./codex-jsonl-reader";
import { findCodexSessionFileForReading, resolveCodexHome } from "./codex-session-fork";

export interface CodexSessionMessagesInput {
  codexHome?: string;
  sessionId: string;
  workingDirectory: string;
  minimumRefreshIntervalMs?: number;
}

export interface CodexUserVisibleActivity {
  content: string;
  createdAt: string;
  sourceId?: string;
  turnSourceId?: string;
}

interface CachedTranscript {
  size: number;
  ino: number;
  ctimeMs: number;
  mtimeMs: number;
  refreshedAt: number;
  messages: ReplaceMessageInput[];
  latestActivity: CodexUserVisibleActivity | null;
  activities: CodexUserVisibleActivity[];
  activityTurns: { sourceId: string; createdAt: string }[];
}

const resolvedFiles = new RetainedCache<string>(1024 * 1024, 256, 5 * 60_000);
let cacheGeneration = 0;
const fileResolutionInFlight = new Map<string, Promise<string | null>>();
const transcriptCache = new RetainedCache<CachedTranscript>(16 * 1024 * 1024, 32, 5 * 60_000);
const transcriptReadsInFlight = new Map<string, Promise<CachedTranscript>>();
const MAX_CONCURRENT_TRANSCRIPT_PARSES = 2;
const DEFAULT_TRANSCRIPT_REFRESH_INTERVAL_MS = 400;
const transcriptParseWaiters: Array<() => void> = [];
let activeTranscriptParses = 0;
const transcriptCacheMetrics = {
  parses: 0,
  hits: 0,
  throttledHits: 0,
  resolutions: 0,
  maxConcurrentParses: 0,
};

async function acquireTranscriptParseSlot(): Promise<void> {
  if (activeTranscriptParses >= MAX_CONCURRENT_TRANSCRIPT_PARSES) {
    await new Promise<void>((resolve) => transcriptParseWaiters.push(resolve));
    return;
  }
  activeTranscriptParses += 1;
  transcriptCacheMetrics.maxConcurrentParses = Math.max(
    transcriptCacheMetrics.maxConcurrentParses,
    activeTranscriptParses,
  );
}

function releaseTranscriptParseSlot(): void {
  const waiter = transcriptParseWaiters.shift();
  if (waiter) waiter(); // Transfer the occupied slot; no admission gap for a new reader.
  else activeTranscriptParses -= 1;
}

function cloneMessages(messages: ReplaceMessageInput[]): ReplaceMessageInput[] {
  return messages.map((message) => ({ ...message }));
}

async function resolveSessionFile(input: CodexSessionMessagesInput): Promise<string | null> {
  const codexHome = resolveCodexHome(input.codexHome);
  const key = `${codexHome}\0${input.sessionId.trim()}\0${input.workingDirectory.trim()}`;
  const cached = resolvedFiles.get(key);
  if (cached) {
    try { await stat(cached); return cached; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      resolvedFiles.delete(key);
    }
  }
  const existing = fileResolutionInFlight.get(key);
  if (existing) return existing;

  const generation = cacheGeneration;
  const pending = findCodexSessionFileForReading({
    codexHome,
    sessionId: input.sessionId.trim(),
    workingDirectory: input.workingDirectory.trim(),
  }).then((filePath) => {
    transcriptCacheMetrics.resolutions += 1;
    if (filePath && generation === cacheGeneration) resolvedFiles.set(key, filePath, 2 * (key.length + filePath.length) + 128);
    return filePath;
  }).finally(() => { if (fileResolutionInFlight.get(key) === pending) fileResolutionInFlight.delete(key); });
  fileResolutionInFlight.set(key, pending);
  return pending;
}

export function getCodexSessionMessageCacheMetrics() {
  return { ...transcriptCacheMetrics, ...transcriptCache.metrics(), resolvedFiles: resolvedFiles.metrics().entries,
    inFlight: transcriptReadsInFlight.size, activeParses: activeTranscriptParses, queuedParses: transcriptParseWaiters.length };
}

export function clearCodexSessionMessageCaches(): void {
  cacheGeneration += 1;
  resolvedFiles.clear();
  // Keep in-flight coalescing until work settles; generation prevents repopulation.
  transcriptCache.clear();

  transcriptCacheMetrics.parses = 0;
  transcriptCacheMetrics.hits = 0;
  transcriptCacheMetrics.throttledHits = 0;
  transcriptCacheMetrics.resolutions = 0;
  transcriptCacheMetrics.maxConcurrentParses = 0;
}

export async function readLatestCodexUserVisibleActivity(
  input: CodexSessionMessagesInput,
): Promise<CodexUserVisibleActivity | null> {
  const filePath = await resolveSessionFile(input);
  if (!filePath) return null;
  // Activity reads normally follow authoritative hydration in the same poll,
  // so this reuses that stat-matched cache while still observing standalone
  // commentary updates immediately.
  const transcript = await readCodexTranscriptFromFile(filePath, 0).catch(() => null);
  return transcript?.latestActivity ? { ...transcript.latestActivity } : null;
}

/** Explicit public commentary only; never import reasoning or tool summaries. */
export async function readCodexUserVisibleActivities(input: CodexSessionMessagesInput & { startedAt?: string }): Promise<CodexUserVisibleActivity[]> {
  const filePath = await resolveSessionFile(input);
  if (!filePath) throw new Error("Native Codex commentary transcript is not available yet");
  const transcript = await readCodexTranscriptFromFile(filePath, 0);
  const startedAt = Date.parse(input.startedAt ?? '');
  const boundary = Number.isFinite(startedAt)
    ? transcript.activityTurns.find((turn) => Date.parse(turn.createdAt) >= startedAt)
      ?? transcript.activityTurns.at(-1)
    : transcript.activityTurns.at(-1);
  return transcript.activities.filter((activity) => activity.turnSourceId === (boundary?.sourceId ?? '0')
    && (!Number.isFinite(startedAt) || Date.parse(activity.createdAt) >= startedAt))
    .map((activity) => ({ ...activity }));
}

export async function readCodexSessionMessages(
  input: CodexSessionMessagesInput,
): Promise<ReplaceMessageInput[]> {
  const sessionId = input.sessionId.trim();
  const workingDirectory = input.workingDirectory.trim();
  if (!sessionId || !workingDirectory) {
    return [];
  }

  const filePath = await resolveSessionFile({ ...input, sessionId, workingDirectory });
  if (!filePath) {
    return [];
  }

  return readCodexSessionMessagesFromFile(filePath, {
    minimumRefreshIntervalMs: input.minimumRefreshIntervalMs,
  });
}

export async function readCodexSessionMessagesFromFile(
  filePath: string,
  options: { minimumRefreshIntervalMs?: number } = {},
): Promise<ReplaceMessageInput[]> {
  const transcript = await readCodexTranscriptFromFile(filePath, options.minimumRefreshIntervalMs);
  return cloneMessages(transcript.messages);
}

async function readCodexTranscriptFromFile(
  filePath: string,
  minimumRefreshIntervalMs = DEFAULT_TRANSCRIPT_REFRESH_INTERVAL_MS,
): Promise<CachedTranscript> {
  const generation = cacheGeneration;
  const fileStats = await stat(filePath);
  const cached = transcriptCache.get(filePath);
  if (cached && cached.size === fileStats.size && cached.mtimeMs === fileStats.mtimeMs && cached.ino === fileStats.ino && cached.ctimeMs === fileStats.ctimeMs) {
    transcriptCacheMetrics.hits += 1;
    return cached;
  }
  if (cached && cached.ino === fileStats.ino && fileStats.size > cached.size && Date.now() - cached.refreshedAt < Math.max(0, minimumRefreshIntervalMs)) {
    transcriptCacheMetrics.throttledHits += 1;
    return cached;
  }

  const existing = transcriptReadsInFlight.get(filePath);
  if (existing) return existing;

  const pending = (async () => {
    await acquireTranscriptParseSlot();
    try {
      const importer = new CodexMessageImporter();
      let latestActivity: CodexUserVisibleActivity | null = null;
      const activities: CodexUserVisibleActivity[] = [];
      let turnSourceId = "0";
      const activityTurns: { sourceId: string; createdAt: string }[] = [];
      const activityMirrors = new Map<string, Set<number>>();
      let recordIndex = 0;
      await readCodexJsonlRecords(filePath, (record) => {
        importer.addRecord(record);
        recordIndex += 1;
        const event = extractEventMessage(record);
        if (event && event.timestampMs !== null) {
          const key = JSON.stringify([event.type, event.phase, event.content]);
          const otherSource = event.source === 'event_msg' ? 'response_item' : 'event_msg';
          const bucket = Math.floor(event.timestampMs / 500);
          const mirrored = [bucket - 1, bucket, bucket + 1].some((candidate) => {
            const mirrors = activityMirrors.get(`${otherSource}:${candidate}:${key}`);
            return mirrors && [...mirrors].some((at) => Math.abs(at - event.timestampMs!) <= 500);
          });
          if (mirrored) return;
          const ownKey = `${event.source}:${bucket}:${key}`;
          const timestamps = activityMirrors.get(ownKey) ?? new Set<number>();
          timestamps.add(event.timestampMs);
          activityMirrors.set(ownKey, timestamps);
        }
        if (event?.type === "user_message" && !isInjectedAgentContext(event.content)) {
          latestActivity = null;
          turnSourceId = String(recordIndex);
          activityTurns.push({ sourceId: turnSourceId, createdAt: event.createdAt });
        } else if (event?.type === "agent_message" && event.phase === "commentary" && event.content.trim()) {
          latestActivity = { content: event.content.trim(), createdAt: event.createdAt };
          activities.push({ ...latestActivity, sourceId: String(recordIndex), turnSourceId });
        } else if (extractCodexTurnError(record)) {
          latestActivity = null;
        }
      });
      const messages = importer.finish();
      transcriptCacheMetrics.parses += 1;
      const transcript = {
        size: fileStats.size,
        ino: fileStats.ino,
        ctimeMs: fileStats.ctimeMs,
        mtimeMs: fileStats.mtimeMs,
        refreshedAt: Date.now(),
        messages,
        latestActivity,
        activities,
        activityTurns,
      } satisfies CachedTranscript;
      // Count UTF-16 payloads plus conservative per-record overhead; no serialized copy.
      const bytes = messages.reduce((n, m) => n + m.content.length * 2 + 256, 0)
        + activities.reduce((n, a) => n + a.content.length * 2 + 256, 0) + activityTurns.length * 128;
      if (generation === cacheGeneration) transcriptCache.set(filePath, transcript, bytes);
      reportRetentionMetrics("transcripts", getCodexSessionMessageCacheMetrics());
      return transcript;
    } finally {
      releaseTranscriptParseSlot();
    }
  })().finally(() => { if (transcriptReadsInFlight.get(filePath) === pending) transcriptReadsInFlight.delete(filePath); });
  transcriptReadsInFlight.set(filePath, pending);
  return pending;
}
