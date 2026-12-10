import type { FindResult, TopicResult } from "./search";

export interface IndexInfo {
  last_indexed_at: string | null;
  last_full_at: string | null;
  age_seconds: number | null;
  topics: number;
  evidence: number;
  schema_version: string | null;
  keywords_available: boolean;
  stale: boolean;
  refreshed: Record<string, unknown> | null;
  refresh_error: string | null;
  access: { level: string; role: string };
}

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "unknown");

export function renderFind(result: FindResult, index: IndexInfo): string {
  const lines: string[] = [];
  lines.push(`Index: ${index.topics} topics, ${index.evidence} evidence; last indexed ${index.last_indexed_at ?? "never"}${index.stale ? " (STALE)" : ""}; keywords ${index.keywords_available ? "available" : "not yet installed (schema v5 pending)"}`);
  if (index.refresh_error) lines.push(`Refresh failed, using the existing copy: ${index.refresh_error}`);
  if (result.cap.hit) lines.push(`Showing ${result.results.length} of ${result.cap.total_matches} matches (cap ${result.cap.limit} hit; raise --limit or narrow --terms).`);
  if (!result.results.length) lines.push("No topics matched.");
  result.results.forEach((r, i) => lines.push(...renderResult(r, i + 1)));
  return lines.join("\n");
}

function renderResult(r: TopicResult, n: number): string[] {
  const why = r.matched.map((m) => `${m.search}:${m.mode}:"${m.term}"`).join(", ") || "filter";
  return [
    `${n}. ${r.name} [${r.kind}]${r.archived ? " (archived)" : ""}  id=${r.topic_id}`,
    `   matched: ${why}`,
    `   fresh: source ${day(r.freshness.latest_source_at)}, activity ${day(r.freshness.activity_at)} (${r.freshness.activity_basis}), topic updated ${day(r.freshness.topic_updated_at)}; evidence ${r.evidence_count}`,
    ...(r.purpose ? [`   purpose: ${r.purpose.slice(0, 200)}`] : []),
    ...r.sources.map((s) => `   source: ${s.source_type} "${s.title.slice(0, 80)}" ${day(s.source_time)} [${s.author_kind}] -> ${s.open}`),
  ];
}
