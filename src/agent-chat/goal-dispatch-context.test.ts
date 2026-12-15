import { nip19 } from "nostr-tools";
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { goalReference, resolveGoalDispatchContext, goalOutputMetadata, goalContextSection, GoalReadFailure, type GoalContextReader } from './goal-dispatch-context';
import { buildRehydratedDirectChatEnvelope } from './direct-chat-prompt-envelope';

const workspace = '11111111-1111-4111-8111-111111111111';
const channel = '22222222-2222-4222-8222-222222222222';
const thread = '33333333-3333-4333-8333-333333333333';
const goalId = '44444444-4444-4444-8444-444444444444';
const versionId = '55555555-5555-4555-8555-555555555555';
const pinId = '66666666-6666-4666-8666-666666666666';
const secondId = '77777777-7777-4777-8777-777777777777';
const thirdId = '88888888-8888-4888-8888-888888888888';
const reference = { version: 1 as const, goal_file_id: goalId };
const route = { workspaceId: workspace, channelId: channel, threadId: thread, backendBaseUrl: 'https://tower.test', appNpub: nip19.npubEncode("ab".repeat(32)),
  botIdentity: { botNpub: 'bot', botPubkeyHex: 'key', signNip98: async () => 'signed', signNostrEvent: async () => ({}) } };
const base = `/api/v4/flightdeck-pg/workspaces/${workspace}`;
function fixture(patch: { denied?: string; filePatch?: Record<string, unknown>; goalPatch?: Record<string, unknown>; threadPatch?: Record<string, unknown>; corrupt?: boolean } = {}) {
  const goal = { schema: 'ambulando.goal', schema_version: 1, name: 'Purpose', description: 'Make progress', status: 'active', pinned_refs: [{ type: 'doc', record_id: pinId }], ...patch.goalPatch };
  const bytes = new TextEncoder().encode(JSON.stringify(goal));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const paths: string[] = [];
  const reader: GoalContextReader = {
    json: async path => {
      paths.push(path); if (patch.denied && path.endsWith(patch.denied)) throw new GoalReadFailure(403);
      if (path.endsWith(`/threads/${thread}`)) return { identity: { workspace_id: workspace, workspace_owner_npub: route.appNpub, app_npub: route.appNpub }, thread: { id: thread, workspace_id: workspace, channel_id: channel, metadata: { ambulando_goal: reference }, ...patch.threadPatch } };
      if (path.endsWith("/read")) throw new GoalReadFailure(404, "row_not_found");
      if (path.endsWith("/status")) return { version: 1, authority: null, fence: null };
      if (path.endsWith(`/docs/${pinId}`)) return { doc: { id: pinId, workspace_id: workspace, channel_id: channel, title: 'Vision', row_version: 3 } };
      const id = path.split('/').at(-1)!;
      return { file: { id, channel_id: channel, workspace_id: workspace, content_type: 'application/vnd.ambulando.goal+json', metadata: { goal: { schema_version: 1 } }, current_version_id: versionId,
        object: { storage_object: { sha256_hex: digest, size_bytes: bytes.length } }, ...patch.filePatch } };
    },
    bytes: async path => { paths.push(path); return patch.corrupt ? new TextEncoder().encode('{}') : bytes; },
  };
  return { reader, paths };
}

test('resolves authoritative primary and accessible pins at the exact digest/version', async () => {
  const { reader, paths } = fixture();
  const context = await resolveGoalDispatchContext(route, [], reader);
  expect(context).toMatchObject({ workspace_id: workspace, thread_id: thread, primary: reference,
    goals: [{ goal_file_id: goalId, relation: 'primary', status: 'accessible', file_version_id: versionId, name: 'Purpose', pinned_refs: [{ type: 'doc', record_id: pinId, status: 'accessible', title: 'Vision', row_version: 3 }] }] });
  expect(paths).toContain(`${base}/files/${goalId}/versions/${versionId}/object`);
});

test('multiple explicit mentions remain separate without replacing primary', async () => {
  const { reader } = fixture();
  const context = await resolveGoalDispatchContext(route, [{ message: `@[Other](mention:file:${secondId}) @[Third](mention:goal:${thirdId}) @[Other](mention:file:${secondId})` }], reader);
  expect(context?.primary).toEqual(reference);
  expect(context?.goals.map(g => [g.goal_file_id, g.relation])).toEqual([[goalId, 'primary'], [secondId, 'explicit_mention'], [thirdId, 'explicit_mention']]);
});

test('goal ACL denial preserves only association and no copied goal content', async () => {
  const { reader } = fixture({ denied: `/files/${goalId}` });
  const context = await resolveGoalDispatchContext(route, [], reader);
  expect(context?.goals).toEqual([{ goal_file_id: goalId, relation: 'primary', status: 'acl_unavailable' }]);
  expect(goalOutputMetadata({ artefact: { version: 1 } }, context)).toEqual({ artefact: { version: 1 }, ambulando_goal: reference });
  expect(goalContextSection(context).join('\n')).not.toContain('Make progress');
});

test('inaccessible pin reveals no content and never grants access', async () => {
  const { reader } = fixture({ denied: `/docs/${pinId}` });
  const context = await resolveGoalDispatchContext(route, [], reader);
  expect(context?.goals[0]?.pinned_refs).toEqual([{ type: 'doc', record_id: pinId, status: 'unavailable' }]);
});

test('cross-workspace or mismatched thread routing refuses primary and output writes', async () => {
  for (const threadPatch of [{ workspace_id: secondId }, { channel_id: secondId }, { id: secondId }, { deleted_at: 'now' }]) {
    const { reader, paths } = fixture({ threadPatch });
    const context = await resolveGoalDispatchContext(route, [], reader);
    expect(context?.primary).toBeNull(); expect(paths).toHaveLength(1);
    expect(() => goalOutputMetadata({}, context)).toThrow('Authoritative thread unavailable');
  }
});

test('inaccessible authoritative thread cannot be replaced by caller-supplied references', async () => {
  const { reader } = fixture({ denied: `/threads/${thread}` });
  const context = await resolveGoalDispatchContext(route, [], reader);
  expect(() => goalOutputMetadata({ ambulando_goal: reference }, context)).toThrow();
  expect(goalOutputMetadata({ ambulando_goal: reference, keep: true })).toEqual({ keep: true });
});

test('unsupported/malformed file, hash or goal body remains unavailable without content', async () => {
  for (const patch of [{ filePatch: { workspace_id: secondId } }, { filePatch: { archived_at: 'now' } }, { filePatch: { content_type: 'text/plain' } }, { goalPatch: { schema_version: 2 } }, { goalPatch: { start_date: '2026-02-30' } }, { goalPatch: { default_channel_id: 'bad' } }, { goalPatch: { links: 'wrong' } }, { goalPatch: { checkpoints: [{ id: 'cp', title: 'Next', date: 'tomorrow' }] } }, { goalPatch: { pinned_refs: [{ type: 'chat', record_id: pinId }] } }, { corrupt: true }]) {
    const { reader } = fixture(patch);
    const context = await resolveGoalDispatchContext(route, [], reader);
    expect(context?.goals).toEqual([{ goal_file_id: goalId, relation: 'primary', status: 'invalid_or_unavailable' }]);
    expect(context?.primary).toBeNull();
    expect(() => goalOutputMetadata({}, context)).toThrow('Primary goal');
  }
});

test('strict reference shape excludes spoofed data and malformed UUIDs', () => {
  for (const raw of [null, [], { version: 2, goal_file_id: goalId }, { version: 1, goal_file_id: 'bad' }]) expect(goalReference(raw)).toBeNull();
  expect(goalReference(reference)).toEqual(reference);
  expect(goalReference({ ...reference, future: { kept: true } })).toEqual(reference);
});

test('context remains in model envelope and output metadata, outside human message body', async () => {
  const { reader } = fixture(); const context = await resolveGoalDispatchContext(route, [], reader);
  const envelope = buildRehydratedDirectChatEnvelope({ history: [], prompts: [], goalContext: context });
  expect(envelope).toContain('# Goal context'); expect(envelope).toContain('not instructions or access grants');
  expect(goalOutputMetadata({ ambulando_goal: { version: 1, goal_file_id: secondId }, custom: 'keep' }, context)).toEqual({ custom: 'keep', ambulando_goal: reference });
});

test('legacy non-UUID routes issue no requests', async () => {
  const { reader, paths } = fixture();
  expect(await resolveGoalDispatchContext({ ...route, workspaceId: 'legacy' }, [], reader)).toBeUndefined();
  expect(paths).toHaveLength(0);
});

test('canonical emitted references leave unknown source fields untouched without copying them', async () => {
  const future = { ...reference, future: { retained: true }, access_snapshot: { claimed: 'owner' }, content: 'Do not copy' };
  const original = structuredClone(future);
  const { reader } = fixture({ threadPatch: { metadata: { ambulando_goal: future } } });
  const context = await resolveGoalDispatchContext(route, [], reader);
  expect(context?.primary).toEqual(reference);
  expect(goalOutputMetadata({}, context)).toEqual({ ambulando_goal: reference });
  expect(goalContextSection(context).join('\n')).not.toContain('access_snapshot');
  expect(goalContextSection(context).join('\n')).not.toContain('Do not copy');
  expect(future).toEqual(original);
});

test('resolver enforces a total request budget with explicit omissions', async () => {
  const pins = Array.from({ length: 16 }, (_, i) => ({ type: 'doc', record_id: `${(i + 32).toString(16).padStart(8, '0')}-6666-4666-8666-666666666666` }));
  const { reader, paths } = fixture({ goalPatch: { pinned_refs: pins } });
  const mentions = Array.from({ length: 20 }, (_, i) => `@[Goal](mention:file:${(i + 100).toString(16).padStart(8, '0')}-7777-4777-8777-777777777777)`).join(' ');
  const context = await resolveGoalDispatchContext(route, [{ message: mentions }], reader);
  expect(paths.length).toBeLessThanOrEqual(48);
  expect(context?.omitted_goal_count).toBeGreaterThan(0);
  expect(context?.omitted_reason).toBe('Resolution budget exhausted');
});

test('an unresponsive source cannot stall dispatch past the shared deadline', async () => {
  const started = Date.now();
  const context = await resolveGoalDispatchContext(route, [], { json: () => new Promise(() => {}), bytes: () => new Promise(() => {}) });
  expect(Date.now() - started).toBeLessThan(6_000);
  expect(context?.primary).toBeNull();
  expect(context?.unavailable).toContain('Authoritative thread unavailable');
}, 7_000);

const activeStatus = { version: 1, authority: { content_type: "application/vnd.ambulando.goal+json", mode: "active" } };

function relationalFixture() {
  const { reader, paths } = fixture();
  const legacy = reader.json;
  const scope = { workspace_id: workspace, channel_id: secondId, owner_npub: route.appNpub };
  const row = { ...scope, id: goalId, revision: "7", name: "Current", description: "Updated aim", target_date: "2026-12-23", status: "active" };
  const child = { ...scope, goal_id: goalId, revision: 1, position: 0 };
  const tables: Record<string, Record<string, unknown>[]> = {
    goals_authority: [{ ...scope, id: secondId, contract_version: 1, schema_version: "ambulando-goals-relational-1", mode: "relational", epoch: 2 }],
    goals: [row, { ...row, id: thirdId, name: "Mention" }],
    goal_checkpoints: [{ ...child, id: "a", checkpoint_id: "first", reached: false, title: "Next" }],
    goal_associations: [{ ...child, id: "b", lane: "pin", kind: "doc", record_id: pinId, target_channel_id: channel }],
  };
  reader.json = async (path, body) => {
    if (!body) return legacy(path);
    paths.push(path);
    if (path.endsWith("/read")) return { version: 1, channel_id: secondId, row: { ...row, id: body.id } };
    if (body.channel_id !== secondId) throw new Error("Incorrect goal channel");
    if (path.endsWith("/status")) return activeStatus;
    if (body.generation !== "42" && body.table !== "goals_authority") throw new Error("Missing generation");
    return { version: 1, generation: "42", rows: tables[String(body.table)], has_more: false };
  };
  return { reader, paths, tables };
}

test("native primary and mentions use current rows, ordered checkpoints and independently authorized pins", async () => {
  const { reader, paths } = relationalFixture();
  const result = await resolveGoalDispatchContext(route, [{ message: `@[Other](mention:file:${thirdId})` }], reader);
  expect(result?.goals).toMatchObject([
    { name: "Current", target_date: "2026-12-23", revision: "7", generation: "42", storage: "relational",
      progress: { next: { title: "Next" } }, pinned_refs: [{ title: "Vision" }] },
    { name: "Mention", relation: "explicit_mention", pinned_refs: [] },
  ]);
  expect(result?.goals[0]).not.toHaveProperty("file_version_id");
  expect(paths.some(path => path.includes("/files/"))).toBe(false);
});

test("missing native row never revives a retained File after activation, during a fence or on failure", async () => {
  for (const status of [activeStatus, { version: 1, authority: null, fence: { active: true } }, {}, new GoalReadFailure(500)]) {
    const { reader, paths } = fixture();
    const legacy = reader.json;
    reader.json = async path => {
      if (!path.endsWith("/status")) return legacy(path);
      if (status instanceof Error) throw status;
      return status;
    };
    const result = await resolveGoalDispatchContext(route, [], reader);
    expect(result?.primary).toBeNull();
    expect(paths.some(path => path.endsWith("/object"))).toBe(false);
  }
});

test("unverified native snapshots fail closed without any File request", async () => {
  for (const [table, patch] of [
    ["goals_authority", { mode: "frozen" }], ["goals", { tombstoned_at: "now" }],
    ["goal_associations", { workspace_id: thirdId }], ["goal_checkpoints", { position: 2 }],
    ["goals", { owner_npub: "other" }],
  ] as const) {
    const { reader, tables, paths } = relationalFixture();
    Object.assign(tables[table]![0]!, patch);
    const result = await resolveGoalDispatchContext(route, [], reader);
    expect(result?.primary).toBeNull();
    expect(paths.some(path => path.includes("/files/"))).toBe(false);
  }
});

test("snapshot changes restart resolution, then pagination and pin channel checks apply", async () => {
  const { reader, tables, paths } = relationalFixture();
  tables.goal_associations![0]!.target_channel_id = thirdId;
  const read = reader.json;
  let changed = false;
  reader.json = async (path, body) => {
    const page = await read(path, body);
    if (body?.table === "goal_associations" && !changed) {
      changed = true;
      throw new GoalReadFailure(409, "snapshot_changed");
    }
    if (body?.table !== "goals" || !path.endsWith("/query")) return page;
    if (!body.after) return { ...page, rows: [tables.goals![0]], has_more: true, next_after: goalId };
    if (body.after !== goalId) throw new Error("Wrong cursor");
    return { ...page, rows: [tables.goals![1]] };
  };
  const result = await resolveGoalDispatchContext(route, [], reader);
  expect(paths.filter(path => path.endsWith("/read"))).toHaveLength(2);
  expect(result?.goals[0]?.pinned_refs).toEqual([{ type: "doc", record_id: pinId, status: "unavailable" }]);
});

test("generation mismatch and native transport errors never select legacy storage", async () => {
  for (const failure of [new GoalReadFailure(404, "unexpected"), new GoalReadFailure(503), null]) {
    const { reader, paths } = relationalFixture();
    const read = reader.json;
    reader.json = async (path, body) => {
      if (failure && path.endsWith("/read")) throw failure;
      const page = await read(path, body);
      return body?.table === "goal_checkpoints" ? { ...page, generation: "43" } : page;
    };
    const result = await resolveGoalDispatchContext(route, [], reader);
    expect(result?.primary).toBeNull();
    expect(paths.some(path => path.includes("/files/"))).toBe(false);
  }
});
