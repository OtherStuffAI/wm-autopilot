import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  canonicalProposalDigest,
  inboxAttemptId,
  inboxOptionId,
  inboxPreparationId,
  inboxProposalId,
  loadCanonicalProposalExample,
  validatePersonalInboxProposal,
  type InboxCaptureContext,
} from "./personal-inbox";

/** Tower rejects a channel `agent_chat.context_prompt` longer than 8000 characters. */
const CONTEXT_PROMPT_MAX = 8_000;
/** SHA-256 of the defaults document, pinned identically by the Android and Mac client test suites. */
const CLIENT_BUNDLED_DEFAULTS_SHA256 = "bfce448f2b0d506a0ea665908a5195da3ccaf0a76c675a3c551ad26b4c8b929d";
const defaults = readFileSync(resolve(import.meta.dir, "../../docs/ambulando-inbox-channel-defaults.md"), "utf8").trim();

const ctx: InboxCaptureContext = {
  channelId: "66666666-6666-4666-8666-666666666666",
  bindingId: "77777777-7777-4777-8777-777777777777",
  ownerActorId: "88888888-8888-4888-8888-888888888888",
  ownerNpub: "npub1owner",
  assignedCosActorId: "99999999-9999-4999-8999-999999999999",
  assignedCosNpub: "npub1cos",
  assignmentRevision: "1",
  captureItemId: "22222222-2222-4222-8222-222222222222",
  processingGeneration: "1",
  sourceMessageId: "33333333-3333-4333-8333-333333333333",
  sourceThreadId: "33333333-3333-4333-8333-333333333333",
  sourceRowVersion: "1",
  skillVersion: "processing-inbox.v1",
  contractVersion: 1,
};
const capturedAt = "2026-12-08T01:25:00.000Z";
const namespace = { workspaceId: "11111111-1111-4111-8111-111111111111", appNpub: "npub1app" };

function runScript(prepRowVersion: string) {
  const script = defaults.slice(defaults.indexOf("import{createHash"));
  const dir = mkdtempSync(join(tmpdir(), "inbox-defaults-"));
  try {
    const proposal = loadCanonicalProposalExample() as Record<string, unknown>;
    writeFileSync(join(dir, "build.mjs"), script);
    writeFileSync(join(dir, "proposal.json"), JSON.stringify(proposal));
    writeFileSync(join(dir, "ctx.json"), JSON.stringify({
      workspace_id: namespace.workspaceId, app_npub: namespace.appNpub, capture_item_id: ctx.captureItemId,
      processing_generation: ctx.processingGeneration, source_message_id: ctx.sourceMessageId, captured_at: capturedAt,
      source_row_version: ctx.sourceRowVersion, assignment_revision: ctx.assignmentRevision,
      agent_actor_id: ctx.assignedCosActorId, agent_npub: ctx.assignedCosNpub, channel_id: ctx.channelId,
      prep_row_version: prepRowVersion,
    }));
    const run = Bun.spawnSync(["bun", "build.mjs", "ctx.json", "proposal.json"], { cwd: dir });
    expect(run.exitCode).toBe(0);
    return {
      batch: JSON.parse(run.stdout.toString()) as { client_mutation_id: string; ops: Array<Record<string, any>> },
      proposalId: /proposalId (\S+)/.exec(run.stderr.toString())![1]!,
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("Inbox channel defaults", () => {
  test("fit the channel context prompt limit and name the pinned manifest digest", () => {
    expect(defaults.length).toBeLessThanOrEqual(CONTEXT_PROMPT_MAX);
    expect(defaults).toContain("45e24eefaab6f24fc589305d70531112219c2b22a18248d0bbec7d05f65900ab");
  });

  test("the document bytes match the copies bundled by the Android and Mac clients", () => {
    // Android (core/src/main/resources/inbox/inbox-channel-defaults.md) and Mac
    // (AmbulandoCore/TypedInbox/Resources/inbox-channel-defaults.md) pin this same digest in their own tests. Change it in all
    // three places together; a drifted copy fails whichever repository holds it.
    const bytes = readFileSync(resolve(import.meta.dir, "../../docs/ambulando-inbox-channel-defaults.md"));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(CLIENT_BUNDLED_DEFAULTS_SHA256);
  });

  test("the builder script derives the same ids and digest as the contract implementation", () => {
    const { batch, proposalId } = runScript("0");
    const raw = loadCanonicalProposalExample();
    const validated = validatePersonalInboxProposal(raw, {
      captureItemId: ctx.captureItemId, processingGeneration: ctx.processingGeneration,
      sourceMessageId: ctx.sourceMessageId, sourceRowVersion: ctx.sourceRowVersion, assignmentRevision: ctx.assignmentRevision,
    });
    const expectedProposal = inboxProposalId(namespace, ctx, inboxAttemptId(`inbox:${ctx.captureItemId}:${ctx.processingGeneration}:${ctx.assignmentRevision}`));
    expect(proposalId).toBe(expectedProposal);
    const [proposalOp, ...rest] = batch.ops;
    expect(proposalOp!.table).toBe("capture_proposals");
    expect(proposalOp!.key).toBe(expectedProposal);
    expect(proposalOp!.data.content_sha256).toBe(canonicalProposalDigest(validated));
    const prepOp = rest.at(-1)!;
    expect(prepOp).toMatchObject({ table: "capture_preparations", key: inboxPreparationId(namespace, ctx), kind: "insert", expected_row_version: "0" });
    expect(prepOp.data).toMatchObject({ status: "ready", proposal_id: expectedProposal, runtime_kind: "autopilot" });
    const options = rest.slice(0, -1);
    expect(options.map((op) => op.key)).toEqual(validated.options.map((o) => inboxOptionId(expectedProposal, o.option_key)));
    expect(batch.ops.every((op) => op.kind === "insert" ? op.container_id === ctx.channelId : op.container_id === undefined)).toBe(true);
  });

  test("the preparation lease is the immutable capture time, so every invocation emits the same bytes", async () => {
    const first = runScript("0");
    await Bun.sleep(15);
    const second = runScript("0");
    expect(JSON.stringify(second.batch)).toBe(JSON.stringify(first.batch));
    expect(first.batch.ops.at(-1)!.data.lease_expires_at).toBe(capturedAt);
    const update = runScript("3").batch;
    expect(update.ops.at(-1)).toMatchObject({ kind: "update", expected_row_version: "3" });
    expect(update.ops.at(-1)!.container_id).toBeUndefined();
    // A different preparation version is a different request, so it must not reuse the first mutation id.
    expect(update.client_mutation_id).not.toBe(first.batch.client_mutation_id);
  });
});

/**
 * Emulates the documented generic App Data v5 batch semantics (tower src/app-data/service.ts `batch`):
 * receipts keyed by mutation id and hashed over the whole request, replay on an identical hash,
 * 409 `mutation_id_reused` on a changed one, per-row CAS with whole-batch rollback.
 */
class AppDataServer {
  rows = new Map<string, { version: number; data: unknown }>();
  receipts = new Map<string, { hash: string; results: unknown[] }>();
  post(body: { client_mutation_id: string; ops: Array<Record<string, any>> }) {
    const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const receipt = this.receipts.get(body.client_mutation_id);
    if (receipt) {
      return receipt.hash === hash ? { status: 200, replayed: true } : { status: 409, error: "mutation_id_reused" };
    }
    const staged = new Map(this.rows);
    for (const [index, op] of body.ops.entries()) {
      const k = `${op.table}/${op.key}`;
      const current = staged.get(k)?.version ?? 0;
      if (current !== Number(op.expected_row_version)) return { status: 409, conflict: true, failed_index: index };
      staged.set(k, { version: current + 1, data: op.data });
    }
    this.rows = staged;
    this.receipts.set(body.client_mutation_id, { hash, results: body.ops });
    return { status: 200, replayed: false };
  }
}

describe("Inbox defaults retry against generic App Data semantics", () => {
  test("a lost response is retried with identical bytes and replays without a duplicate card", async () => {
    const server = new AppDataServer();
    const first = runScript("0").batch;
    expect(server.post(first)).toMatchObject({ status: 200, replayed: false });
    await Bun.sleep(15); // the response was lost; the agent rebuilds the batch later
    const retry = runScript("0").batch;
    expect(server.post(retry)).toMatchObject({ status: 200, replayed: true });
    expect([...server.rows.keys()].filter((k) => k.startsWith("capture_proposals/"))).toHaveLength(1);
  });

  test("changed bytes under a reused mutation id are refused distinctly from a CAS conflict", () => {
    const server = new AppDataServer();
    const batch = runScript("0").batch;
    server.post(batch);
    const tampered = structuredClone(batch);
    tampered.ops.at(-1)!.data.lease_expires_at = new Date().toISOString();
    expect(server.post(tampered)).toEqual({ status: 409, error: "mutation_id_reused" });
  });

  test("a stale preparation version is a CAS conflict that rolls back the whole batch", () => {
    const server = new AppDataServer();
    server.rows.set(`capture_preparations/${inboxPreparationId(namespace, ctx)}`, { version: 2, data: {} });
    const result = server.post(runScript("0").batch);
    expect(result).toMatchObject({ status: 409, conflict: true });
    expect([...server.rows.keys()].some((k) => k.startsWith("capture_proposals/"))).toBe(false);
  });
});
