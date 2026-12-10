import type { TopicStore } from "./store";

export type SearchKind = "name" | "alias" | "keyword" | "description" | "evidence";
export type ActivityBasis = "source_event" | "last_human_activity" | "index_time";

export interface WhyMatched { search: SearchKind; mode: string; term: string }
export interface SourceLink { evidence_id: string; source_type: string; record_id: string; channel_id: string | null; thread_id: string | null; title: string; source_time: string | null; author_kind: string; open: string }
export interface TopicResult {
  topic_id: string;
  name: string;
  kind: string;
  archived: boolean;
  matched: WhyMatched[];
  score: number;
  tier: "identity" | "context";
  freshness: { topic_updated_at: string | null; latest_source_at: string | null; last_human_activity_at: string | null; activity_at: string | null; activity_basis: ActivityBasis };
  evidence_count: number;
  evidence_matched: number;
  parent_topic_id: string | null;
  keywords: string[];
  aliases: string[];
  purpose: string;
  sources: SourceLink[];
}
export interface FindOptions {
  terms: string[];
  windowMs?: number | null;
  kind?: string | null;
  childOf?: string | null;
  parentOf?: string | null;
  limit?: number;
  includeArchived?: boolean;
  now?: number;
}
export interface FindResult {
  terms: string[];
  filters: { window_ms: number | null; kind: string | null; child_of: string | null; parent_of: string | null };
  cap: { limit: number; hit: boolean; total_matches: number };
  results: TopicResult[];
  searches_run: string[];
}

const WEIGHT: Record<string, number> = {
  name_exact: 100, name_prefix: 80, name_words: 62, alias_exact: 90, alias_words: 70, keyword_exact: 72, keyword_words: 56, description: 30, evidence: 20,
};

/** Splits "--terms" input into trimmed, lowercased, de-duplicated terms. */
export function parseTerms(input: string | undefined | null): string[] {
  return [...new Set((input ?? "").split(",").map((t) => t.trim().toLowerCase().replace(/\s+/g, " ")).filter(Boolean))];
}

/** "7d", "12h", "90m", "2w" to milliseconds. */
export function parseWindow(input: string | undefined | null): number | null {
  if (!input) return null;
  const match = /^(\d+)\s*([mhdw])$/i.exec(input.trim());
  if (!match) throw new Error(`Invalid --window ${input}; use forms like 90m, 12h, 7d, 2w.`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[match[2]!.toLowerCase() as "m" | "h" | "d" | "w"];
  return Number(match[1]) * unit;
}

const words = (term: string) => term.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Every word must appear (phrase when several); the last word of a short term also matches as a prefix. */
function ftsQuery(term: string, column: string | null): string | null {
  const parts = words(term).map((w) => `"${w.replace(/"/g, '""')}"`);
  if (!parts.length) return null;
  const phrase = parts.length === 1 ? parts[0]! : `(${parts.join(" ")})`;
  return column ? `{${column}} : ${phrase}` : phrase;
}

interface Hit { topicKey: string; hit: WhyMatched; weight: number; evidenceKey?: string }

function ftsTopics(store: TopicStore, term: string, columns: string[], kind: SearchKind, mode: string, weight: number): Hit[] {
  const q = ftsQuery(term, columns.join(" "));
  if (!q) return [];
  const rows = store.db.query("SELECT t.key AS key FROM topics_fts f JOIN topics t ON t.rowid = f.rowid WHERE topics_fts MATCH ?").all(q) as { key: string }[];
  return rows.map((r) => ({ topicKey: r.key, hit: { search: kind, mode, term }, weight }));
}

const searchName = async (store: TopicStore, term: string): Promise<Hit[]> => {
  const exact = store.db.query("SELECT key FROM topics WHERE name_norm = ?").all(term) as { key: string }[];
  const prefix = store.db.query("SELECT key FROM topics WHERE name_norm LIKE ? ESCAPE '\\'").all(`${term.replace(/[\\%_]/g, "\\$&")}%`) as { key: string }[];
  return [
    ...exact.map((r) => ({ topicKey: r.key, hit: { search: "name", mode: "exact", term } as WhyMatched, weight: WEIGHT.name_exact! })),
    ...prefix.map((r) => ({ topicKey: r.key, hit: { search: "name", mode: "prefix", term } as WhyMatched, weight: WEIGHT.name_prefix! })),
    ...ftsTopics(store, term, ["name"], "name", "words", WEIGHT.name_words!),
  ];
};
const searchAlias = async (store: TopicStore, term: string): Promise<Hit[]> => [
  ...(store.db.query("SELECT key FROM topics WHERE aliases_norm LIKE ? ESCAPE '\\'").all(`%|${term.replace(/[\\%_]/g, "\\$&")}|%`) as { key: string }[]).map((r) => ({ topicKey: r.key, hit: { search: "alias", mode: "exact", term } as WhyMatched, weight: WEIGHT.alias_exact! })),
  ...ftsTopics(store, term, ["aliases"], "alias", "words", WEIGHT.alias_words!),
];
const searchKeywords = async (store: TopicStore, term: string): Promise<Hit[]> => [
  ...(store.db.query("SELECT key FROM topics WHERE keywords_norm LIKE ? ESCAPE '\\'").all(`%|${term.replace(/[\\%_]/g, "\\$&")}|%`) as { key: string }[]).map((r) => ({ topicKey: r.key, hit: { search: "keyword", mode: "exact", term } as WhyMatched, weight: WEIGHT.keyword_exact! })),
  ...ftsTopics(store, term, ["keywords"], "keyword", "words", WEIGHT.keyword_words!),
];
const searchDescription = async (store: TopicStore, term: string): Promise<Hit[]> => ftsTopics(store, term, ["description", "purpose"], "description", "words", WEIGHT.description!);
const searchEvidence = async (store: TopicStore, term: string): Promise<Hit[]> => {
  const q = ftsQuery(term, null);
  if (!q) return [];
  const rows = store.db.query("SELECT e.key AS ekey, e.topic_key AS topic FROM evidence_fts f JOIN evidence e ON e.rowid = f.rowid WHERE evidence_fts MATCH ?").all(q) as { ekey: string; topic: string }[];
  return rows.map((r) => ({ topicKey: r.topic, evidenceKey: r.ekey, hit: { search: "evidence", mode: "title_or_explanation", term } as WhyMatched, weight: WEIGHT.evidence! }));
};

interface TopicRow { key: string; name: string; kind: string; archived: number; aliases_json: string; keywords_json: string; purpose: string; description: string; broader_topic_id: string | null; topic_updated_at: string | null; last_human_activity_at: string | null; changed_at: string | null }
interface EvRow { key: string; topic_key: string; source_type: string; record_id: string; channel_id: string | null; thread_id: string | null; title: string; source_time: string | null; ingested_at: string | null; author_kind: string; score_bp: number; changed_at: string | null }

/** Source time first, then the topic's last human activity, then the time the row was indexed. */
function activityOf(topic: TopicRow, latestSource: string | null): { at: string | null; basis: ActivityBasis } {
  if (latestSource) return { at: latestSource, basis: "source_event" };
  if (topic.last_human_activity_at) return { at: topic.last_human_activity_at, basis: "last_human_activity" };
  return { at: topic.changed_at ? new Date(topic.changed_at).toISOString() : null, basis: "index_time" };
}

/**
 * Runs the independent searches (name, aliases, keywords, description/purpose, evidence) concurrently against the local copy,
 * applies the kind/time/parent filters, and merges the hits into one ranked list with the reasons each topic matched.
 * Identity matches (name, alias, keyword) always rank above context matches (description, evidence). No model is involved.
 */
export async function findTopics(store: TopicStore, options: FindOptions): Promise<FindResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 10, 50));
  const now = options.now ?? Date.now();
  const terms = options.terms;
  const searches = terms.flatMap((term) => [searchName(store, term), searchAlias(store, term), searchKeywords(store, term), searchDescription(store, term), searchEvidence(store, term)]);
  const hits = (await Promise.all(searches)).flat();

  const topicRows = new Map((store.db.query("SELECT key,name,kind,archived,aliases_json,keywords_json,purpose,description,broader_topic_id,topic_updated_at,last_human_activity_at,changed_at FROM topics").all() as TopicRow[]).map((t) => [t.key, t]));
  const evidenceByTopic = new Map<string, EvRow[]>();
  for (const e of store.db.query("SELECT key,topic_key,source_type,record_id,channel_id,thread_id,title,source_time,ingested_at,author_kind,score_bp,changed_at FROM evidence ORDER BY score_bp DESC").all() as EvRow[]) {
    const list = evidenceByTopic.get(e.topic_key) ?? [];
    list.push(e);
    evidenceByTopic.set(e.topic_key, list);
  }

  const merged = new Map<string, { best: Map<string, Hit>; evidence: Set<string> }>();
  if (terms.length) {
    for (const hit of hits) {
      if (!topicRows.has(hit.topicKey)) continue;
      const entry = merged.get(hit.topicKey) ?? { best: new Map(), evidence: new Set() };
      const id = `${hit.hit.search}|${hit.hit.term}`;
      if (!entry.best.has(id) || entry.best.get(id)!.weight < hit.weight) entry.best.set(id, hit);
      if (hit.evidenceKey) entry.evidence.add(hit.evidenceKey);
      merged.set(hit.topicKey, entry);
    }
  } else {
    for (const key of topicRows.keys()) merged.set(key, { best: new Map(), evidence: new Set() });
  }

  const parentOfTarget = options.parentOf ? topicRows.get(options.parentOf)?.broader_topic_id ?? "\u0000" : null;
  const results: TopicResult[] = [];
  for (const [key, entry] of merged) {
    const topic = topicRows.get(key)!;
    if (!options.includeArchived && topic.archived) continue;
    if (options.kind && topic.kind !== options.kind) continue;
    if (options.childOf && topic.broader_topic_id !== options.childOf) continue;
    if (parentOfTarget !== null && key !== parentOfTarget) continue;
    const evidence = evidenceByTopic.get(key) ?? [];
    const latestSource = evidence.map((e) => e.source_time).filter((t): t is string => Boolean(t)).sort().at(-1) ?? null;
    const activity = activityOf(topic, latestSource);
    if (options.windowMs && (!activity.at || now - Date.parse(activity.at) > options.windowMs)) continue;
    const matched = [...entry.best.values()].map((h) => h.hit);
    const identityScore = [...entry.best.values()].filter((h) => h.hit.search !== "description" && h.hit.search !== "evidence").reduce((sum, h) => sum + h.weight, 0);
    const contextScore = [...entry.best.values()].filter((h) => h.hit.search === "description").reduce((sum, h) => sum + h.weight, 0)
      + (entry.evidence.size ? WEIGHT.evidence! + Math.min(entry.evidence.size - 1, 5) * 2 : 0);
    results.push({
      topic_id: key,
      name: topic.name,
      kind: topic.kind,
      archived: topic.archived === 1,
      matched,
      score: identityScore + contextScore,
      tier: identityScore > 0 ? "identity" : "context",
      freshness: { topic_updated_at: topic.topic_updated_at, latest_source_at: latestSource, last_human_activity_at: topic.last_human_activity_at, activity_at: activity.at, activity_basis: activity.basis },
      evidence_count: evidence.length,
      evidence_matched: entry.evidence.size,
      parent_topic_id: topic.broader_topic_id,
      keywords: JSON.parse(topic.keywords_json || "[]"),
      aliases: JSON.parse(topic.aliases_json || "[]"),
      purpose: topic.purpose || topic.description,
      sources: evidence.slice().sort((a, b) => (b.source_time ?? "").localeCompare(a.source_time ?? "")).slice(0, 3).map(toLink),
    });
  }
  results.sort((a, b) => (a.tier === b.tier ? 0 : a.tier === "identity" ? -1 : 1) || b.score - a.score || (b.freshness.activity_at ?? "").localeCompare(a.freshness.activity_at ?? "") || a.name.localeCompare(b.name));
  return {
    terms,
    filters: { window_ms: options.windowMs ?? null, kind: options.kind ?? null, child_of: options.childOf ?? null, parent_of: options.parentOf ?? null },
    cap: { limit, hit: results.length > limit, total_matches: results.length },
    results: results.slice(0, limit),
    searches_run: terms.length ? ["name", "alias", "keyword", "description", "evidence"] : ["filters_only"],
  };
}

export function toLink(e: Pick<EvRow, "key" | "source_type" | "record_id" | "channel_id" | "thread_id" | "title" | "source_time" | "author_kind">): SourceLink {
  return { evidence_id: e.key, source_type: e.source_type, record_id: e.record_id, channel_id: e.channel_id, thread_id: e.thread_id, title: e.title, source_time: e.source_time, author_kind: e.author_kind, open: `ambulando topics source ${e.key}` };
}
