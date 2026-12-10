import { chmodSync } from "node:fs";
import { readCapabilityIdentity } from "../mcp/capability-client";
import { checkLocalAccess, verifyTopicsAccess, type AccessResult } from "./access";
import { clearStoreFiles, cohortId, loadTopicsConfig, saveTopicsConfig, storePathFor, TopicsRefusal, topicsDataDir, type TopicsConfig } from "./config";
import { renderFind, type IndexInfo } from "./render";
import { findTopics, parseTerms, parseWindow, toLink } from "./search";
import { TopicStore } from "./store";
import { AUTO_REFRESH_MS, indexAgeMs, refreshIndex, type RefreshStats } from "./sync";
import { createBrokerTransport, type Json, type TopicsTransport } from "./transport";

export interface TopicsSession { workspaceId: string; origin: string; appNpub: string; viewerNpub: string | null }
export interface TopicsDeps {
  dataDir?: string;
  session?: () => Promise<TopicsSession>;
  transport?: (origin: string) => TopicsTransport;
  /** Reads the underlying record through the supported Flight Deck path (same ACLs). */
  openSource?: (args: string[]) => Promise<string>;
  now?: () => number;
}
export interface TopicsIo { stdout: (text: string) => void; stderr: (text: string) => void }

const ACCESS_RECHECK_MS = 10 * 60 * 1000;
const COMMANDS: Record<string, string[]> = {
  init: ["owner", "agent", "epoch", "channel"],
  find: ["terms", "window", "kind", "limit", "child-of", "parent-of", "include-archived", "no-refresh", "refresh", "full"],
  show: ["children", "evidence", "no-refresh"],
  source: ["no-refresh"],
  status: ["refresh", "full"],
  clear: [],
};
const BOOLEAN = new Set(["json", "help", "children", "evidence", "include-archived", "no-refresh", "refresh", "full"]);

export function parseTopicsArgs(argv: string[]): { command: string; positionals: string[]; flags: Map<string, string | true> } {
  const [command, ...rest] = argv;
  if (!command || !(command in COMMANDS)) throw new Error(`Unknown topics command: ${command ?? "(none)"}. Use find, show, source, status, init or clear.`);
  const allowed = new Set([...COMMANDS[command]!, "json", "help", "workspace"]);
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("--")) { positionals.push(arg); continue; }
    const name = arg.slice(2);
    if (!allowed.has(name)) throw new Error(`Unsupported option ${arg} for topics ${command}.`);
    if (flags.has(name)) throw new Error(`Duplicate option ${arg}.`);
    if (BOOLEAN.has(name)) { flags.set(name, true); continue; }
    const value = rest[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} requires a value.`);
    flags.set(name, value);
  }
  return { command, positionals, flags };
}

async function defaultSession(): Promise<TopicsSession> {
  const sessionId = Bun.env.SESSION_ID;
  if (!sessionId || !Bun.env.WINGMAN_CAPABILITY?.trim()) throw new TopicsRefusal("no_capability", "The topic index needs a bound agent session (capability broker); no session capability is available.");
  // Loaded lazily: the Flight Deck CLI pulls in the wider Autopilot runtime, which index searches and tests never need.
  const { fetchFlightDeckDispatchContext } = await import("../flightdeck-pg/cli");
  const context = await fetchFlightDeckDispatchContext({ sessionId, wingmanUrl: Bun.env.WINGMAN_URL ?? null });
  const workspace = (context.workspace ?? {}) as Json;
  if (!workspace.workspaceId || !workspace.backendBaseUrl || !workspace.sourceAppNpub) throw new TopicsRefusal("no_workspace_context", "This session has no workspace routing (workspace, backend or app).");
  const identity = await readCapabilityIdentity().catch(() => null);
  return { workspaceId: workspace.workspaceId, origin: workspace.backendBaseUrl, appNpub: workspace.sourceAppNpub, viewerNpub: identity?.botNpub ?? null };
}

async function defaultOpenSource(args: string[]): Promise<string> {
  const { runFlightDeckPgCli } = await import("../flightdeck-pg/cli");
  let out = "";
  let err = "";
  const result = await runFlightDeckPgCli(args, { stdout: (t) => { out += t; }, stderr: (t) => { err += t; } });
  if (result.exitCode !== 0) throw new Error(err || "source read failed");
  return out;
}

const stripCohortPrefix = (id: string) => id.replace(/^[a-f0-9]{10}\./, "");

export async function runTopicsCli(argv: string[], io: TopicsIo, deps: TopicsDeps = {}): Promise<number> {
  const asJson = argv.includes("--json");
  const fail = (code: string, message: string, exit = 1) => {
    io.stderr(asJson ? JSON.stringify({ ok: false, error: { code, message } }, null, 2) : `${code}: ${message}`);
    return exit;
  };
  try {
    const { command, positionals, flags } = parseTopicsArgs(argv);
    const dataDir = deps.dataDir ?? topicsDataDir();
    const now = deps.now ?? Date.now;
    const session = await (deps.session ?? defaultSession)();
    if (flags.has("workspace") && String(flags.get("workspace")).toLowerCase() !== session.workspaceId.toLowerCase()) {
      throw new TopicsRefusal("outside_workspace", "--workspace does not match this session's workspace; the topic index only runs in the owner's own workspace.");
    }
    const transport = (deps.transport ?? ((origin) => createBrokerTransport({ origin })))(session.origin);

    if (command === "init") return initCommand(flags, session, transport, dataDir, io, asJson);
    const config = loadTopicsConfig(dataDir);
    checkLocalAccess(config, session.workspaceId, session.viewerNpub);
    const dbPath = storePathFor(dataDir, { workspaceId: config.workspaceId, viewerNpub: session.viewerNpub!, origin: session.origin, channelId: config.channelId });
    if (command === "clear") {
      const removed = clearStoreFiles(dbPath);
      io.stdout(asJson ? JSON.stringify({ ok: true, removed_files: removed }) : `Cleared the local topic index (${removed} files).`);
      return 0;
    }
    const store = new TopicStore(dbPath);
    try {
      const access = await ensureAccess({ store, transport, config, session, now, dbPath });
      const refresh = await maybeRefresh({ store, transport, config, session, flags, command, now });
      const index = indexInfo(store, access, refresh, now());
      if (command === "status") return emit(io, true, { ok: true, index }, "");
      if (command === "find") {
        const terms = parseTerms(flags.get("terms") as string | undefined);
        const windowMs = parseWindow(flags.get("window") as string | undefined);
        const kind = (flags.get("kind") as string | undefined) ?? null;
        const childOf = flags.get("child-of") ? stripCohortPrefix(String(flags.get("child-of"))) : null;
        const parentOf = flags.get("parent-of") ? stripCohortPrefix(String(flags.get("parent-of"))) : null;
        if (!terms.length && !windowMs && !kind && !childOf && !parentOf) throw new Error("topics find needs --terms or at least one filter (--window, --kind, --child-of, --parent-of).");
        const limit = flags.get("limit") ? Number(flags.get("limit")) : 10;
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer.");
        const started = now();
        const result = await findTopics(store, { terms, windowMs, kind, childOf, parentOf, limit, includeArchived: flags.has("include-archived"), now: now() });
        const payload = { ok: true, ...result, search_ms: now() - started, index };
        return emit(io, asJson, payload, renderFind(result, index));
      }
      if (command === "show") return showCommand(store, positionals[0], flags, index, io, asJson);
      return sourceCommand(store, positionals[0], config, deps.openSource ?? defaultOpenSource, io);
    } finally {
      store.close();
    }
  } catch (error) {
    if (error instanceof TopicsRefusal) return fail(error.code, error.message, 2);
    return fail("error", error instanceof Error ? error.message : String(error));
  }
}

function emit(io: TopicsIo, asJson: boolean, payload: unknown, text: string): number {
  io.stdout(asJson ? JSON.stringify(payload, null, 2) : text);
  return 0;
}

async function initCommand(flags: Map<string, string | true>, session: TopicsSession, transport: TopicsTransport, dataDir: string, io: TopicsIo, asJson: boolean): Promise<number> {
  const need = (name: string) => { const v = flags.get(name); if (typeof v !== "string") throw new Error(`topics init requires --${name}.`); return v; };
  const config: TopicsConfig = { workspaceId: session.workspaceId, ownerNpub: need("owner"), agentNpub: need("agent"), assignmentEpoch: Number(need("epoch")), channelId: need("channel") };
  if (!Number.isSafeInteger(config.assignmentEpoch) || config.assignmentEpoch < 1) throw new Error("--epoch must be a positive integer.");
  const access = await verifyTopicsAccess({ transport, config, contextWorkspaceId: session.workspaceId, viewerNpub: session.viewerNpub });
  saveTopicsConfig(dataDir, config);
  chmodSync(dataDir, 0o700);
  const payload = { ok: true, configured: { ...config, cohort_id: cohortId(config.ownerNpub, config.agentNpub, config.assignmentEpoch) }, access };
  io.stdout(asJson ? JSON.stringify(payload, null, 2) : `Topic index configured for ${config.workspaceId} (access: ${access.level}, role: ${access.role}).`);
  return 0;
}

async function ensureAccess(input: { store: TopicStore; transport: TopicsTransport; config: TopicsConfig; session: TopicsSession; now: () => number; dbPath: string }): Promise<AccessResult> {
  const { store, config, session, now } = input;
  const cached = store.getMeta("access");
  if (cached) {
    const parsed = JSON.parse(cached) as { verified_at: number; result: AccessResult };
    if (now() - parsed.verified_at < ACCESS_RECHECK_MS && parsed.result.viewerNpub === session.viewerNpub) return parsed.result;
  }
  try {
    const result = await verifyTopicsAccess({ transport: input.transport, config, contextWorkspaceId: session.workspaceId, viewerNpub: session.viewerNpub });
    store.setMeta("access", JSON.stringify({ verified_at: now(), result }));
    return result;
  } catch (error) {
    // A lost or changed grant must not leave readable index content behind.
    if (error instanceof TopicsRefusal && ["access_lost", "channel_not_private", "not_cohort_channel"].includes(error.code)) store.clear();
    throw error;
  }
}

async function maybeRefresh(input: { store: TopicStore; transport: TopicsTransport; config: TopicsConfig; session: TopicsSession; flags: Map<string, string | true>; command: string; now: () => number }): Promise<{ stats: RefreshStats | null; error: string | null }> {
  const { store, flags, now } = input;
  const age = indexAgeMs(store, now());
  const forced = flags.has("refresh") || flags.has("full");
  const due = age === null || age > AUTO_REFRESH_MS;
  if (flags.has("no-refresh") || (!forced && !due) || (input.command === "status" && !forced)) {
    if (age === null && input.command !== "status") throw new TopicsRefusal("no_index", "No local topic index yet; run without --no-refresh to build it.");
    return { stats: null, error: null };
  }
  try {
    return { stats: await refreshIndex({ store, transport: input.transport, config: input.config, appNpub: input.session.appNpub, full: flags.has("full"), now }), error: null };
  } catch (error) {
    if (error instanceof TopicsRefusal) throw error;
    if (age === null) throw error;
    return { stats: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function indexInfo(store: TopicStore, access: AccessResult, refresh: { stats: RefreshStats | null; error: string | null }, now: number): IndexInfo {
  const counts = store.counts();
  const age = indexAgeMs(store, now);
  return {
    last_indexed_at: store.getMeta("last_indexed_at"),
    last_full_at: store.getMeta("last_full_at"),
    age_seconds: age === null ? null : Math.round(age / 1000),
    ...counts,
    schema_version: store.getMeta("schema_version"),
    keywords_available: store.getMeta("has_keywords_column") === "1",
    stale: age === null || age > AUTO_REFRESH_MS * 3 || Boolean(refresh.error),
    refreshed: refresh.stats ? { ...refresh.stats } : null,
    refresh_error: refresh.error,
    access: { level: access.level, role: access.role },
  };
}

function showCommand(store: TopicStore, idArg: string | undefined, flags: Map<string, string | true>, index: IndexInfo, io: TopicsIo, asJson: boolean): number {
  if (!idArg) throw new Error("topics show requires a topic id.");
  const id = stripCohortPrefix(idArg);
  const topic = store.db.query("SELECT * FROM topics WHERE key = ?").get(id) as Json | null;
  if (!topic) throw new Error(`No topic ${id} in the local index.`);
  const evidence = store.db.query("SELECT * FROM evidence WHERE topic_key = ? ORDER BY COALESCE(source_time, '') DESC").all(id) as Json[];
  const toEvidence = (e: Json) => ({ ...toLink({ key: e.key, source_type: e.source_type, record_id: e.record_id, channel_id: e.channel_id, thread_id: e.thread_id, title: e.title, source_time: e.source_time, author_kind: e.author_kind }), explanation: e.explanation, score_bp: e.score_bp, status: e.status, pinned: e.pinned === 1 });
  const children = flags.has("children") ? (store.db.query("SELECT key,name,kind FROM topics WHERE broader_topic_id = ? ORDER BY name").all(id) as Json[]) : undefined;
  const payload = {
    ok: true,
    topic: {
      topic_id: topic.key, name: topic.name, kind: topic.kind, role: topic.role, archived: topic.archived === 1, aliases: JSON.parse(topic.aliases_json), keywords: JSON.parse(topic.keywords_json),
      purpose: topic.purpose || topic.description, parent_topic_id: topic.broader_topic_id, source_origin: topic.source_origin,
      freshness: { topic_updated_at: topic.topic_updated_at, last_human_activity_at: topic.last_human_activity_at, latest_source_at: evidence.map((e) => e.source_time).filter(Boolean).sort().at(-1) ?? null },
      evidence_count: evidence.length,
    },
    ...(children ? { children: children.map((c) => ({ topic_id: c.key, name: c.name, kind: c.kind })) } : {}),
    evidence: (flags.has("evidence") ? evidence : evidence.slice(0, 5)).map(toEvidence),
    evidence_truncated: !flags.has("evidence") && evidence.length > 5,
    index,
  };
  io.stdout(JSON.stringify(payload, null, 2));
  return 0;
}

async function sourceCommand(store: TopicStore, idArg: string | undefined, config: TopicsConfig, open: (args: string[]) => Promise<string>, io: TopicsIo): Promise<number> {
  if (!idArg) throw new Error("topics source requires an evidence id.");
  const id = stripCohortPrefix(idArg);
  const e = store.db.query("SELECT * FROM evidence WHERE key = ?").get(id) as Json | null;
  if (!e) throw new Error(`No evidence ${id} in the local index.`);
  const command = e.source_type === "message" ? ["message", "show"] : e.source_type === "task" ? ["task", "show"] : e.source_type === "doc" ? ["doc", "show"] : e.source_type === "file" ? ["file", "show"] : null;
  if (!command) throw new Error(`Evidence ${id} has source type ${e.source_type}, which has no supported reader.`);
  const args = [...command, e.record_id, ...(e.source_type === "doc" ? ["--body"] : []), "--workspace", config.workspaceId, "--json"];
  const record = JSON.parse(await open(args));
  io.stdout(JSON.stringify({ ok: true, evidence: { evidence_id: e.key, topic_id: e.topic_key, source_type: e.source_type, record_id: e.record_id, channel_id: e.channel_id, thread_id: e.thread_id, title: e.title, source_time: e.source_time, explanation: e.explanation, author_kind: e.author_kind }, record }, null, 2));
  return 0;
}
