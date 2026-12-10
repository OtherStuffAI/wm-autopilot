import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runTopicsCli, type TopicsDeps, type TopicsSession } from "./cli";
import { cohortId, saveTopicsConfig, storePathFor, type TopicsConfig } from "./config";
import { findTopics, parseTerms, parseWindow } from "./search";
import { TopicStore } from "./store";
import { refreshIndex } from "./sync";
import { TopicsRequestError, type Json, type TopicsTransport } from "./transport";

const OWNER = "npub1owner";
const AGENT = "npub1agent";
const WORKSPACE = "2e5caefd-dd65-45d2-b747-ee874e8e5fc9";
const CHANNEL = "1cbbb3a9-219b-4aa9-93f7-51d173f9f92a";
const APP = "npub1app";
const config: TopicsConfig = { workspaceId: WORKSPACE, ownerNpub: OWNER, agentNpub: AGENT, assignmentEpoch: 2, channelId: CHANNEL };
const COHORT = cohortId(OWNER, AGENT, 2);
const NOW = Date.parse("2026-12-10T02:00:00.000Z");

const topicRow = (key: string, name: string, extra: Json = {}): Json => ({
  id: `1018d70960.${key}`, topic_key: key, name, kind: "topic", aliases_json: "[]", description: "", archived: false, visible: true, merged_into: null, deleted_at: null,
  container_id: CHANNEL, cohort_id: COHORT, changed_at: "2026-12-08T00:00:00.000+00:00", topic_updated_at: "2026-12-03T00:00:00.000+00:00", body_json: "{}", source_origin: "discovered", ...extra,
});
const evidenceRow = (key: string, topic: string, title: string, at: string, extra: Json = {}): Json => ({
  id: `1018d70960.${key}`, evidence_key: key, topic_key: topic, source_type: "message", record_id: `rec-${key}`, channel_id: "chan", thread_id: null, source_title: title, explanation: "", score_bp: 9000,
  status: "active", visible: true, deleted_at: null, container_id: CHANNEL, changed_at: "2026-12-08T00:00:00.000+00:00", body_json: JSON.stringify({ source_event_at: at }), ...extra,
});

const marathon = topicRow("topic_gcm", "2027 Gold Coast Marathon entry information", {
  description: "Retain the entry-opening and ballot information.",
  aliases_json: JSON.stringify(["Gold Coat Marathon"]),
  keywords_json: JSON.stringify(["running", "exercise", "race", "marathon", "half marathon", "fitness", "ballot", "entry"]),
});
const alexandria = topicRow("topic_alex", "Alexandria", { kind: "product", description: "Read EPUB books with library storage.", body_json: JSON.stringify({ purpose: "Read EPUB books" }) });
const legacy = topicRow("topic_noKw", "Sourdough starter", { description: "Feeding schedule for the sourdough starter." });

function seeded(extra: Json[] = [], dir?: string): TopicStore {
  const store = new TopicStore(dir ? path.join(dir, "t.sqlite") : ":memory:");
  store.applyTopicRows([marathon, alexandria, legacy, ...extra]);
  store.applyEvidenceRows([
    evidenceRow("ev_1", "topic_gcm", "when does the entries for gold coat marathon open?", "2026-12-03T00:15:35.146Z"),
    evidenceRow("ev_2", "topic_noKw", "Bread baking notes on hydration", "2026-12-09T08:00:00.000Z"),
  ]);
  return store;
}

describe("local copy search", () => {
  test("finds the Gold Coast Marathon through keywords", async () => {
    const found = await findTopics(seeded(), { terms: parseTerms("running,exercise"), now: NOW });
    const top = found.results[0]!;
    expect(top.topic_id).toBe("topic_gcm");
    expect(top.tier).toBe("identity");
    expect(top.matched.filter((m) => m.search === "keyword").map((m) => m.term).sort()).toEqual(["exercise", "running"]);
  });

  test("finds it through a misspelled alias, as a multi-word term", async () => {
    const found = await findTopics(seeded(), { terms: parseTerms("gold coat marathon"), now: NOW });
    expect(found.results[0]!.topic_id).toBe("topic_gcm");
    expect(found.results[0]!.matched.some((m) => m.search === "alias" && m.mode === "exact")).toBe(true);
  });

  test("a topic with no keywords is still found by name, description and evidence", async () => {
    const store = seeded();
    expect((await findTopics(store, { terms: ["sourdough"], now: NOW })).results[0]!.matched.map((m) => m.search)).toContain("name");
    expect((await findTopics(store, { terms: ["feeding"], now: NOW })).results[0]!.matched.map((m) => m.search)).toEqual(["description"]);
    expect((await findTopics(store, { terms: ["hydration"], now: NOW })).results[0]!.matched.map((m) => m.search)).toEqual(["evidence"]);
  });

  test("identity matches (name, alias, keyword) rank above description and evidence matches", async () => {
    const store = seeded([topicRow("topic_desc", "Unrelated", { description: "Mentions marathon in passing, marathon marathon." })]);
    const found = await findTopics(store, { terms: ["marathon"], now: NOW });
    expect(found.results.map((r) => r.topic_id)).toEqual(["topic_gcm", "topic_desc"]);
    expect(found.results[1]!.tier).toBe("context");
  });

  test("cap-hit flag is explicit", async () => {
    const many = Array.from({ length: 12 }, (_, i) => topicRow(`topic_n${i}`, `Nursery ${i}`));
    const found = await findTopics(seeded(many), { terms: ["nursery"], limit: 5, now: NOW });
    expect(found.cap).toEqual({ limit: 5, hit: true, total_matches: 12 });
    expect(found.results).toHaveLength(5);
    expect((await findTopics(seeded(many), { terms: ["nursery"], limit: 20, now: NOW })).cap.hit).toBe(false);
  });

  test("time window uses source event time, then last human activity, then index time", async () => {
    const store = seeded([
      topicRow("topic_human", "Human only", { last_human_activity_at: "2026-12-09T00:00:00.000Z", changed_at: "2026-10-01T00:00:00.000+00:00" }),
      topicRow("topic_indexed", "Indexed only", { changed_at: "2026-12-09T20:00:00.000+00:00" }),
    ]);
    const found = await findTopics(store, { terms: [], windowMs: parseWindow("7d"), now: NOW });
    const byId = new Map(found.results.map((r) => [r.topic_id, r.freshness.activity_basis]));
    expect(byId.get("topic_noKw")).toBe("source_event");
    expect(byId.get("topic_human")).toBe("last_human_activity");
    expect(byId.get("topic_indexed")).toBe("index_time");
    expect(byId.has("topic_gcm")).toBe(false); // last source event 7+ days ago
  });

  test("kind and parent/child filters", async () => {
    const store = seeded([topicRow("topic_child", "Alexandria reader", { body_json: JSON.stringify({ broader_topic_id: "topic_alex" }) })]);
    expect((await findTopics(store, { terms: [], kind: "product", now: NOW })).results.map((r) => r.topic_id)).toEqual(["topic_alex"]);
    expect((await findTopics(store, { terms: [], childOf: "topic_alex", now: NOW })).results.map((r) => r.topic_id)).toEqual(["topic_child"]);
    expect((await findTopics(store, { terms: [], parentOf: "topic_child", now: NOW })).results.map((r) => r.topic_id)).toEqual(["topic_alex"]);
  });

  test("merged and hidden rows are not indexed", () => {
    const store = seeded();
    store.applyTopicRows([{ ...legacy, merged_into: "topic_alex" }]);
    expect(store.counts().topics).toBe(2);
  });
});

/** Fake NStack: serves capabilities and keyset pages of changed_at-ordered rows. */
function fakeTower(state: { topics: Json[]; evidence: Json[]; fail?: number }, calls: Json[] = []): TopicsTransport {
  return {
    async request(method, pathname, body, headers) {
      calls.push({ method, pathname, body, headers });
      if (state.fail) throw new TopicsRequestError(state.fail, "forbidden");
      if (pathname.endsWith("/capabilities")) {
        return headers?.["x-nstack-app-data-manifest-version"]
          ? { storage_manifest_version: "4", tables: [{ name: "cos_topics", binding: { state: "active" } }, { name: "cos_evidence", binding: { state: "active" } }] }
          : { storage_manifest_version: "4", tables: [] };
      }
      const rows = (pathname.includes("cos_topics") ? state.topics : state.evidence)
        .filter((r) => !body?.where?.some((w: Json) => w.column === "changed_at" && !(Date.parse(r.changed_at) > Date.parse(w.value))))
        .sort((a, b) => Date.parse(a.changed_at) - Date.parse(b.changed_at));
      const offset = body?.after ? Number(body.after) : 0;
      const page = rows.slice(offset, offset + body.limit);
      return { rows: page, has_more: offset + page.length < rows.length, after: String(offset + page.length) };
    },
  };
}

describe("refresh", () => {
  test("full read, then a delta read with overlap picks up only changes; a full read removes deletions", async () => {
    const old = { changed_at: "2026-12-01T00:00:00.000+00:00" };
    const state = { topics: [{ ...marathon, ...old }, { ...alexandria, changed_at: "2026-11-10T00:00:00.000+00:00" }], evidence: [evidenceRow("ev_1", "topic_gcm", "x", "2026-12-03T00:00:00Z", old)] };
    const calls: Json[] = [];
    const store = new TopicStore(":memory:");
    let clock = NOW;
    const first = await refreshIndex({ store, transport: fakeTower(state, calls), config, appNpub: APP, now: () => clock });
    expect(first.mode).toBe("full");
    expect(store.counts()).toEqual({ topics: 2, evidence: 1 });
    expect(first.hasKeywordsColumn).toBe(true);

    clock += 60_000;
    state.topics = [...state.topics, topicRow("topic_new", "Brand new", { changed_at: "2026-12-10T01:59:00.000+00:00" })];
    calls.length = 0;
    const delta = await refreshIndex({ store, transport: fakeTower(state, calls), config, appNpub: APP, now: () => clock });
    expect(delta.mode).toBe("delta");
    expect(delta.topicsRead).toBe(2); // the new row and the one inside the overlap; the older row is not re-read
    expect(store.counts().topics).toBe(3);
    expect(calls.find((c) => c.pathname.includes("cos_topics"))!.body.where.some((w: Json) => w.column === "changed_at" && w.op === "gt")).toBe(true);

    state.topics = state.topics.filter((t) => t.topic_key !== "topic_alex");
    clock += 25 * 3600_000;
    const full = await refreshIndex({ store, transport: fakeTower(state), config, appNpub: APP, now: () => clock });
    expect(full.mode).toBe("full");
    expect(store.counts().topics).toBe(2);
    expect(full.removed).toBeGreaterThanOrEqual(1);
  });

  test("access loss clears the local copy", async () => {
    const store = seeded();
    await expect(refreshIndex({ store, transport: fakeTower({ topics: [], evidence: [], fail: 403 }), config, appNpub: APP, full: true })).rejects.toMatchObject({ code: "access_lost" });
    expect(store.counts()).toEqual({ topics: 0, evidence: 0 });
  });
});

describe("cli gating", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "topics-cli-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const session = (over: Partial<TopicsSession> = {}): (() => Promise<TopicsSession>) => async () => ({ workspaceId: WORKSPACE, origin: "https://tower.test", appNpub: APP, viewerNpub: AGENT, ...over });
  const channel = { channel: { id: CHANNEL, workspace_id: WORKSPACE, name: "CoS", metadata: { system_key: "ambulando.chief_of_staff.ontology", chief_of_staff: { kind: "ontology_cohort", cohort_kind: "owner_agent_private", cohort_id: COHORT } } } };
  const tower = (state = { topics: [marathon, alexandria, legacy], evidence: [evidenceRow("ev_1", "topic_gcm", "entries open", "2026-12-03T00:15:35.146Z")] }, grantsStatus = 200, extraGrant = false): TopicsTransport => {
    const data = fakeTower(state);
    return {
      async request(method, p, body, headers) {
        if (/\/members/.test(p)) return { members: [{ actor: { actor_id: "o", npub: OWNER } }, { actor: { actor_id: "a", npub: AGENT } }] };
        if (/\/grants/.test(p)) {
          if (grantsStatus !== 200) throw new TopicsRequestError(grantsStatus, "forbidden");
          return { grants: [{ principal_type: "person", stored_principal_type: "actor", principal_id: "o", permissions: ["channel.read"] }, { principal_type: "person", stored_principal_type: "actor", principal_id: "a", permissions: ["channel.read"] }, ...(extraGrant ? [{ principal_type: "group", principal_id: "g", permissions: ["channel.read"] }] : [])] };
        }
        if (/\/channels\//.test(p)) return channel;
        return data.request(method, p, body, headers);
      },
    };
  };
  const run = async (args: string[], deps: Partial<TopicsDeps> = {}) => {
    let out = "";
    let err = "";
    const code = await runTopicsCli(args, { stdout: (t) => { out += t; }, stderr: (t) => { err += t; } }, { dataDir: dir, session: session(), transport: () => tower(), now: () => NOW, ...deps });
    return { code, out, err };
  };

  test("refuses when not configured", async () => {
    const r = await run(["find", "--terms", "x", "--json"]);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.err).error.code).toBe("not_configured");
  });

  test("refuses outside the owner's workspace and for a viewer outside the cohort", async () => {
    saveTopicsConfig(dir, config);
    const other = await run(["find", "--terms", "x", "--json"], { session: session({ workspaceId: "99999999-0000-4000-8000-000000000000" }) });
    expect(JSON.parse(other.err).error.code).toBe("outside_workspace");
    const stranger = await run(["find", "--terms", "x", "--json"], { session: session({ viewerNpub: "npub1stranger" }) });
    expect(JSON.parse(stranger.err).error.code).toBe("viewer_not_in_cohort");
    const flagged = await run(["find", "--terms", "x", "--workspace", "99999999-0000-4000-8000-000000000000", "--json"]);
    expect(JSON.parse(flagged.err).error.code).toBe("outside_workspace");
    expect(readdirSync(dir).filter((f) => f.endsWith(".sqlite"))).toEqual([]);
  });

  test("refuses a cohort channel shared beyond the owner and agent, and clears the copy", async () => {
    saveTopicsConfig(dir, config);
    expect((await run(["find", "--terms", "alexandria", "--json"])).code).toBe(0);
    const dbPath = storePathFor(dir, { workspaceId: WORKSPACE, viewerNpub: AGENT, origin: "https://tower.test", channelId: CHANNEL });
    const store = new TopicStore(dbPath);
    store.setMeta("access", "");
    store.close();
    const shared = await run(["find", "--terms", "alexandria", "--json"], { transport: () => tower(undefined, 200, true), now: () => NOW + 3600_000 });
    expect(JSON.parse(shared.err).error.code).toBe("channel_not_private");
    const after = new TopicStore(dbPath);
    expect(after.counts().topics).toBe(0);
    after.close();
  });

  test("builds the index, finds topics, reports index freshness and keeps files owner-only", async () => {
    saveTopicsConfig(dir, config);
    const r = await run(["find", "--terms", "running,exercise", "--json"]);
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out);
    expect(body.results[0].topic_id).toBe("topic_gcm");
    expect(body.index.keywords_available).toBe(true);
    expect(body.index.last_indexed_at).toBe(new Date(NOW).toISOString());
    expect(body.cap.hit).toBe(false);
    const db = readdirSync(dir).find((f) => f.endsWith(".sqlite"))!;
    expect(statSync(path.join(dir, db)).mode & 0o077).toBe(0);
    expect(statSync(dir).mode & 0o077).toBe(0);
  });

  test("the server-enforced level is reported when grants are not readable", async () => {
    saveTopicsConfig(dir, config);
    const r = await run(["status"], { transport: () => tower(undefined, 403) });
    expect(JSON.parse(r.out).index.access.level).toBe("server_enforced");
  });

  test("show and source read through the supported reader", async () => {
    saveTopicsConfig(dir, config);
    await run(["find", "--terms", "marathon", "--json"]);
    const shown = JSON.parse((await run(["show", "topic_gcm", "--evidence", "--no-refresh"])).out);
    expect(shown.topic.keywords).toContain("half marathon");
    expect(shown.evidence[0].evidence_id).toBe("ev_1");
    const opened: string[][] = [];
    const source = await run(["source", "ev_1", "--no-refresh"], { openSource: async (args) => { opened.push(args); return JSON.stringify({ message: { id: "rec-ev_1" } }); } });
    expect(JSON.parse(source.out).record.message.id).toBe("rec-ev_1");
    expect(opened[0]).toEqual(["message", "show", "rec-ev_1", "--workspace", WORKSPACE, "--json"]);
  });

  test("find needs terms or a filter, and rejects unknown options", async () => {
    saveTopicsConfig(dir, config);
    expect((await run(["find", "--json"])).code).toBe(1);
    expect((await run(["find", "--terms", "x", "--bogus", "1", "--json"])).err).toContain("Unsupported option");
  });
});
