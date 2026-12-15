import { nip19 } from "nostr-tools";
import type { GoalContextReader } from "./goal-dispatch-context";

type Row = Record<string, unknown>;
export const GOAL_MIME = "application/vnd.ambulando.goal+json";
export class GoalReadFailure extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Goal source unavailable (${status})`);
  }
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid or unavailable Goal authority");
}

function npub(value: unknown): value is string {
  return typeof value === "string" && nip19.decode(value).type === "npub";
}

function revision(row: Row) {
  const value = row.revision;
  check(typeof value === "string" || Number.isSafeInteger(value));
  check(/^[1-9]\d{0,18}$/.test(String(value)) && BigInt(String(value)) <= 9223372036854775807n);
  return String(value);
}

function ordered(rows: Row[]) {
  rows.sort((a, b) => Number(a.position) - Number(b.position));
  rows.forEach((row, index) => {
    check(row.position === index && row.tombstoned_at == null);
    revision(row);
  });
  return rows;
}

function project(row: Row, checkpoints: Row[], associations: Row[]) {
  const children = (rows: Row[]) => rows.filter(child => child.goal_id === row.id);
  const refs = children(associations);
  check(refs.every(ref => ref.lane === "link" || ref.lane === "pin"));
  const lane = (name: string) => ordered(refs.filter(ref => ref.lane === name)).map(ref => ({
    type: ref.kind, record_id: ref.record_id, channel_id: ref.target_channel_id,
  }));
  return {
    schema: "ambulando.goal", schema_version: 1, name: row.name, description: row.description,
    status: row.status, start_date: row.start_date, target_date: row.target_date,
    default_channel_id: row.default_channel_id, links: lane("link"), pinned_refs: lane("pin"),
    checkpoints: ordered(children(checkpoints)).map(cp => {
      check(typeof cp.reached === "boolean");
      return { id: cp.checkpoint_id, title: cp.title, reached: cp.reached, date: cp.date, description: cp.description };
    }),
  };
}

/** Resolve the UUID under the caller's ACL before consulting any retained File. */
export async function resolveGoalSource(reader: GoalContextReader, identity: Row, workspace: string,
  app: string, id: string, loadFile: () => Promise<Row>) {
  check(identity.workspace_id === workspace && identity.app_npub === app && npub(app) && npub(identity.workspace_owner_npub));
  const base = `/api/v4/workspaces/${identity.workspace_owner_npub}/apps/${app}/db/native-v1/${workspace}`;
  const post = (action: "read" | "status" | "query", body: Row) => reader.json(`${base}/${action}`, body);
  async function snapshot() {
    let probe: Row | undefined;
    try {
      probe = await post("read", { version: 1, table: "goals", id });
    } catch (error) {
      if (!(error instanceof GoalReadFailure)) throw error;
      const missing = error.status === 404 && ["namespace_not_available", "row_not_found", "not_found"].includes(error.code ?? "");
      if (!missing && !(error.status === 409 && error.code === "authority_unavailable")) throw error;
    }
    const file = probe ? undefined : await loadFile();
    const channel = probe ? probe.channel_id : file?.channel_id;
    check(typeof channel === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(channel));
    const row = probe?.row as Row | undefined;
    if (probe) check(probe.version === 1 && row?.id === id && row.workspace_id === workspace &&
      row.channel_id === channel && npub(row.owner_npub) && row.tombstoned_at == null);
    const status = await post("status", { channel_id: channel, content_type: GOAL_MIME });
    check(status.version === 1);
    const authority = status.authority as Row | null;
    if (file) {
      check((authority === null || (authority.mode === "staging" && authority.content_type === GOAL_MIME))
        && (status.fence === null || (status.fence as Row).active === false));
      return { file };
    }
    check(row && authority?.mode === "active" && authority.content_type === GOAL_MIME);
    let generation: string | undefined;
    async function query(table: string, after?: string) {
      const page = await post("query", { version: 1, table, channel_id: channel, limit: 200,
        ...(after ? { after } : {}), ...(generation ? { generation } : {}) });
      check(page.version === 1 && typeof page.generation === "string" && page.generation &&
        (!generation || page.generation === generation));
      generation = page.generation;
      return page;
    }
    async function table(name: string) {
      const rows: Row[] = [];
      let after: string | undefined;
      for (;;) {
        const page = await query(name, after);
        check(Array.isArray(page.rows) && page.rows.length <= 200 && typeof page.has_more === "boolean");
        for (const item of page.rows as Row[]) {
          check(typeof item.id === "string" && item.id && (!after || item.id > after)
            && item.workspace_id === workspace && item.channel_id === channel && item.owner_npub === row?.owner_npub);
          after = item.id;
          rows.push(item);
        }
        if (!page.has_more) {
          check(page.next_after == null);
          return rows;
        }
        check(page.rows.length && page.next_after === after);
      }
    }
    const authorities = await table("goals_authority");
    const stamp = authorities[0];
    check(authorities.length === 1 && stamp?.id === channel && stamp.contract_version === 1 &&
      stamp.schema_version === "ambulando-goals-relational-1" && stamp.mode === "relational" &&
      Number.isSafeInteger(stamp.epoch) && Number(stamp.epoch) > 0);
    const current = (await table("goals")).find(goal => goal.id === id);
    check(current && current.tombstoned_at == null);
    const goal = project(current, await table("goal_checkpoints"), await table("goal_associations"));
    await query("goals_authority");
    return { goal, provenance: { storage: "relational", revision: revision(current), generation } };
  }
  for (let attempt = 1; ; attempt++) {
    try { return await snapshot(); }
    catch (error) {
      if (attempt >= 3 || !(error instanceof GoalReadFailure && error.status === 409 && error.code === "snapshot_changed")) throw error;
    }
  }
}
