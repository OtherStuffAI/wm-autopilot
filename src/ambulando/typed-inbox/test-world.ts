import { createHash, randomUUID } from "node:crypto";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import type { FlightDeckPgBotIdentity, FlightDeckPgMessage } from "../../agent-chat/tower-client";
import { AmbulandoConsumerStore } from "../consumer-store";
import { loadCanonicalProposalExample } from "../personal-inbox";
import {
  TYPED_INBOX_COS_PERMISSIONS,
  TYPED_INBOX_MANIFEST_SHA256,
  TYPED_INBOX_MANIFEST_VERSION,
  TYPED_INBOX_OWNER_PERMISSIONS,
  TYPED_INBOX_TABLES,
} from "./contract";
import type { TypedInboxTowerFunctions } from "./backend";

type Row = Record<string, unknown>;

/** Declared indexes (the id tie-breaker is appended) and filterable columns, as the real typed engine enforces them. */
const INDEXES: Record<string, string[][]> = {
  inbox_bindings: [[], ["owner_actor_id"], ["assigned_cos_actor_id"]],
  capture_items: [[], ["source_message_id"], ["source_thread_id"]],
  capture_preparations: [[], ["capture_item_id", "processing_generation"], ["status"]],
  capture_proposals: [[], ["capture_item_id", "processing_generation"], ["source_message_id"]],
  proposal_options: [[], ["proposal_id"]],
  capture_selections: [[], ["capture_item_id"]],
  capture_handoffs: [[], ["capture_item_id"]],
};
const FILTERABLE = new Set([
  "id", "owner_actor_id", "assigned_cos_actor_id", "source_message_id", "source_thread_id", "disposition", "captured_at",
  "capture_item_id", "processing_generation", "status", "proposal_id", "assignment_revision", "assigned_producer_actor_id",
]);
const PRODUCER_TABLES = new Set(["capture_preparations", "capture_proposals", "proposal_options"]);
const INSERT_ONLY = new Set(["capture_proposals", "proposal_options"]);

export interface Actor {
  sk: Uint8Array;
  npub: string;
  actorId: string;
}

function actor(): Actor {
  const sk = generateSecretKey();
  return { sk, npub: nip19.npubEncode(getPublicKey(sk)), actorId: randomUUID() };
}

export interface RecordedRequest {
  actor: string;
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  manifestVersion: string | null;
}

/** Synthetic typed-workspace backend: Flight Deck PG routes plus app-data v5 tables with real-shape CAS/auth. */
export class TypedWorld {
  readonly owner = actor();
  agent = actor();
  readonly workspaceId = randomUUID();
  readonly appNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
  readonly serviceNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
  readonly connectionId = randomUUID();
  readonly channelId = randomUUID();
  readonly origin = "https://tower.test";
  readonly requests: RecordedRequest[] = [];
  readonly tables = new Map<string, Map<string, Row>>();
  readonly receipts = new Map<string, { hash: string; result: Row }>();
  installed: "none" | "v2" | "v3" | "v3-wrong-sha" = "v3";
  capabilitiesStatus: number | null = null;
  grantsReadable = true;
  extraGrants: Row[] = [];
  agentPermissions: string[] = [...TYPED_INBOX_COS_PERMISSIONS];
  channelMetadata: Row = {
    system_key: "ambulando.inbox",
    personal_inbox: { schema_version: 1, owner_npub: this.owner.npub },
  };
  loseNextBatchReply = false;
  messages: FlightDeckPgMessage[] = [];

  constructor() {
    for (const name of TYPED_INBOX_TABLES) this.tables.set(name, new Map());
  }

  agentIdentity(agent: Actor = this.agent): FlightDeckPgBotIdentity {
    return {
      botNpub: agent.npub,
      botPubkeyHex: getPublicKey(agent.sk),
      botSecret: agent.sk,
      towerTransport: { prepare: async (url: string) => url },
      signNip98: async () => "Nostr fake",
      signNostrEvent: async () => ({}),
    } as unknown as FlightDeckPgBotIdentity;
  }

  actors(): Actor[] {
    return [this.owner, this.agent];
  }

  actorFor(npub: string): Actor | undefined {
    return [this.owner, this.agent, ...this.extraActors].find((a) => a.npub === npub);
  }
  extraActors: Actor[] = [];

  channel(): Row {
    return {
      id: this.channelId,
      workspace_id: this.workspaceId,
      kind: "channel",
      name: "Inbox",
      metadata: this.channelMetadata,
    };
  }

  grants(): Row[] {
    const bundle = (a: Actor, permissions: string[]) => ({
      principal_type: "person",
      principal_id: a.actorId,
      principal: { type: "person", id: a.actorId, actor_id: a.actorId, npub: a.npub, kind: "person" },
      permissions,
    });
    return [
      bundle(this.owner, [...TYPED_INBOX_OWNER_PERMISSIONS]),
      bundle(this.agent, this.agentPermissions),
      ...this.extraGrants,
    ];
  }

  rows(table: string): Row[] {
    return [...this.tables.get(table)!.values()];
  }

  insertHuman(table: string, id: string, data: Row): Row {
    const row: Row = {
      id,
      workspace_id: this.workspaceId,
      container_id: this.channelId,
      row_version: "1",
      created_by_actor_id: this.owner.actorId,
      updated_by_actor_id: this.owner.actorId,
      deleted_at: null,
      ...data,
    };
    this.tables.get(table)!.set(id, row);
    return row;
  }

  /** Owner provisions the binding exactly as the typed Android engine does. */
  bind(assignmentRevision = "1", agent = this.agent): Row {
    const existing = this.rows("inbox_bindings")[0];
    const data = {
      owner_actor_id: this.owner.actorId,
      owner_npub: this.owner.npub,
      assigned_cos_actor_id: agent.actorId,
      assigned_cos_npub: agent.npub,
      assignment_revision: assignmentRevision,
      runtime_kind: "autopilot",
      contract_version: 1,
      skill_version: "processing-inbox.v1",
      provisioning_state: "active",
      metadata_json: "{}",
    };
    if (existing) {
      Object.assign(existing, data, {
        row_version: String(Number(existing.row_version) + 1),
      });
      return existing;
    }
    return this.insertHuman("inbox_bindings", randomUUID(), data);
  }

  /** An owner-signed root capture message plus its `capture_items` row. */
  capture(text = "Draft the partner comparison for Rick", withRow = true, mention = true): { message: FlightDeckPgMessage; captureId: string } {
    const messageId = randomUUID();
    const body = mention ? `@[Rick](mention:agent:${this.agent.npub}) ${text}` : text;
    const event = finalizeEvent(
      {
        kind: 33358,
        created_at: Math.floor(Date.now() / 1000),
        content: body,
        tags: [
          ["protocol", "flightdeck_pg_message_instruction"],
          ["workspace_id", this.workspaceId],
          ["channel_id", this.channelId],
          ["thread_id", messageId],
          ["body_sha256", createHash("sha256").update(body).digest("hex")],
        ],
      },
      this.owner.sk,
    );
    const message: FlightDeckPgMessage = {
      id: messageId,
      workspace_id: this.workspaceId,
      channel_id: this.channelId,
      thread_id: messageId,
      thread_source_message_id: messageId,
      body,
      row_version: 1,
      created_by_actor_id: this.owner.actorId,
      created_by_actor_npub: this.owner.npub,
      mentions: mention ? [{ type: "agent", npub: this.agent.npub, label: "Rick" }] : [],
      metadata: {
        agent_instruction_signature: {
          version: 1,
          nostr_event: event,
          body_sha256: createHash("sha256").update(body).digest("hex"),
          signer_npub: this.owner.npub,
        },
      },
    };
    this.messages.push(message);
    const captureId = randomUUID();
    if (!withRow) return { message, captureId };
    this.insertCaptureRow(captureId, messageId);
    return { message, captureId };
  }

  /** The owner's capture row for an already sent message (written after the message, as the client does). */
  insertCaptureRow(captureId: string, messageId: string): void {
    this.insertHuman("capture_items", captureId, {
      source_message_id: messageId,
      source_thread_id: messageId,
      source_row_version: "1",
      captured_at: new Date().toISOString(),
      processing_generation: "1",
      disposition: "active",
      active_proposal_id: null,
      active_selection_id: null,
      active_handoff_id: null,
      processed_at: null,
      metadata_json: "{}",
    });
  }

  /** What the Processing Inbox skill returns for `capture` under the claim's context. */
  proposalOutput(captureId: string, messageId: string, overrides: Row = {}): string {
    const binding = this.rows("inbox_bindings")[0]!;
    const capture = this.tables.get("capture_items")!.get(captureId)!;
    return JSON.stringify({
      ...loadCanonicalProposalExample(),
      capture_item_id: captureId,
      processing_generation: capture.processing_generation,
      source_message_id: messageId,
      source_row_version: "1",
      assignment_revision: binding.assignment_revision,
      ...overrides,
    });
  }

  /** How many times the host listed scopes (one per discovery scan). */
  scopeScans = 0;
  readonly tower: TypedInboxTowerFunctions = {
    fetchChannel: (async () => this.channel()) as unknown as TypedInboxTowerFunctions["fetchChannel"],
    fetchGrants: (async () => {
      if (!this.grantsReadable || !this.agentPermissions.includes("channel.grants.read"))
        throw Object.assign(new Error("denied"), { status: 403, detailCode: "permission_denied" });
      return this.grants();
    }) as unknown as TypedInboxTowerFunctions["fetchGrants"],
    fetchMessages: (async () => ({
      messages: this.messages,
      next_cursor: null,
    })) as unknown as TypedInboxTowerFunctions["fetchMessages"],
    fetchScopes: (async () => {
      this.scopeScans++;
      return {
      scopes: [{ id: "scope-1", name: "Inbox" }],
      next_cursor: null,
    };}) as unknown as TypedInboxTowerFunctions["fetchScopes"],
    fetchScopeChannels: (async () => ({
      channels: [this.channel(), ...this.otherChannels],
      next_cursor: null,
    })) as unknown as TypedInboxTowerFunctions["fetchScopeChannels"],
  };
  /** Ordinary channels listed beside the Inbox. */
  otherChannels: Row[] = [{ id: "ordinary", workspace_id: this.workspaceId, kind: "channel", name: "General", metadata: {} }];

  fetchFor(as: Actor = this.agent): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const suffix = url.pathname.split(`/apps/${this.appNpub}`)[1] ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      const headers = init?.headers as Record<string, string>;
      // The synthetic transport authenticates the configured agent identity.
      this.requests.push({
        actor: as.npub,
        method: String(init?.method),
        path: suffix,
        body,
        manifestVersion: headers["x-nstack-app-data-manifest-version"] ?? null,
      });
      const [status, payload] = await this.route(as, String(init?.method), suffix, body);
      return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  }

  private async route(as: Actor, method: string, suffix: string, body: Record<string, unknown> | null): Promise<[number, Row]> {
    if (suffix === "/capabilities") {
      if (this.capabilitiesStatus) return [this.capabilitiesStatus, { code: "permission_denied" }];
      if (this.installed === "none") return [404, { code: "not_installed" }];
      if (this.installed === "v2") return [409, { code: "unsupported_read_profile" }];
      return [
        200,
        {
          contract: "app-data-v5",
          manifest_version: TYPED_INBOX_MANIFEST_VERSION,
          manifest_sha256: this.installed === "v3" ? TYPED_INBOX_MANIFEST_SHA256 : "0".repeat(64),
          ready: true,
          features: [],
          tables: TYPED_INBOX_TABLES.map((name) => ({ name, binding: { verified: true, state: "active" } })),
        },
      ];
    }
    const query = /^\/tables\/([a-z_]+)\/query$/.exec(suffix);
    if (query && method === "POST") return this.query(query[1]!, body!);
    const rowGet = /^\/tables\/([a-z_]+)\/rows\/([^/]+)$/.exec(suffix);
    if (rowGet && method === "GET") {
      const row = this.tables.get(rowGet[1]!)?.get(rowGet[2]!);
      return row ? [200, { row }] : [404, { code: "unavailable" }];
    }
    if (suffix === "/batch" && method === "POST") return this.batch(as, body!);
    return [400, { code: "bad_request" }];
  }

  private query(table: string, body: Record<string, unknown>): [number, Row] {
    const where = (body.where as Row[]) ?? [];
    const order = ((body.order as Row[]) ?? []).map((o) => String(o.column));
    const eq = where.map((w) => String(w.column));
    if (where.some((w) => !FILTERABLE.has(String(w.column)))) return [400, { code: "bad_filter" }];
    const ok = (INDEXES[table] ?? []).some((cols) => {
      const full = [...cols, "id"];
      const seq = [...eq, ...order];
      return (
        new Set(eq).size === eq.length &&
        eq.every((c) => full.slice(0, eq.length).includes(c)) &&
        order.every((c, i) => full[eq.length + i] === c)
      );
    });
    if (!ok) return [422, { code: "index_required" }];
    const rows = this.rows(table).filter((row) => where.every((w) => row[String(w.column)] === w.value));
    return [200, { rows, has_more: false, after: null }];
  }

  private canComment(as: Actor): boolean {
    return this.grants().some(
      (g) =>
        (g.principal as Row).npub === as.npub &&
        (g.permissions as string[]).includes("comment.create") &&
        (g.permissions as string[]).includes("channel.read"),
    );
  }

  private batch(as: Actor, body: Record<string, unknown>): [number, Row] {
    const mutationId = String(body.client_mutation_id);
    const hash = createHash("sha256").update(JSON.stringify(body.ops)).digest("hex");
    const prior = this.receipts.get(mutationId);
    if (prior) {
      if (prior.hash !== hash) return [409, { code: "mutation_reused" }];
      return [200, { ...prior.result, replayed: true }];
    }
    const ops = body.ops as Row[];
    const staged = new Map(
      [...this.tables.entries()].map(([name, rows]) => [name, new Map([...rows].map(([k, v]) => [k, { ...v }]))]),
    );
    const results: Row[] = [];
    for (const op of ops) {
      const table = String(op.table);
      if (!PRODUCER_TABLES.has(table)) return [404, { code: "unavailable" }];
      if (!this.canComment(as)) return [404, { code: "unavailable" }];
      const rows = staged.get(table)!;
      const key = String(op.key);
      const current = rows.get(key);
      if (op.kind === "insert") {
        if (current) return [409, { code: "row_conflict" }];
        const data = op.data as Row;
        if (table === "capture_preparations") {
          const dup = [...rows.values()].find(
            (r) =>
              r.capture_item_id === data.capture_item_id &&
              r.processing_generation === data.processing_generation &&
              r.assignment_revision === data.assignment_revision &&
              r.assigned_producer_actor_id === data.assigned_producer_actor_id,
          );
          if (dup) return [422, { code: "unique_violation" }];
        }
        rows.set(key, {
          id: key,
          workspace_id: this.workspaceId,
          container_id: op.container_id,
          row_version: "1",
          created_by_actor_id: as.actorId,
          updated_by_actor_id: as.actorId,
          deleted_at: null,
          ...data,
        });
      } else {
        if (INSERT_ONLY.has(table) || !current) return [409, { code: "row_conflict" }];
        if (current.row_version !== op.expected_row_version)
          return [409, { code: "row_conflict", row_version: current.row_version }];
        if (current.created_by_actor_id !== as.actorId) return [404, { code: "unavailable" }];
        rows.set(key, {
          ...current,
          ...(op.data as Row),
          row_version: String(Number(current.row_version) + 1),
        });
      }
      results.push({ table, key });
    }
    for (const [name, rows] of staged) this.tables.set(name, rows);
    const result = { status: "committed", client_mutation_id: mutationId, results, replayed: false };
    this.receipts.set(mutationId, { hash, result });
    if (this.loseNextBatchReply) {
      this.loseNextBatchReply = false;
      throw new TypeError("connection lost");
    }
    return [200, result];
  }

  writeRequests(): RecordedRequest[] {
    return this.requests.filter((r) => r.method !== "GET" && !r.path.endsWith("/query"));
  }
}

export function newStore(): AmbulandoConsumerStore {
  return new AmbulandoConsumerStore(":memory:");
}
