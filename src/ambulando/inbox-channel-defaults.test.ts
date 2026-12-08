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
      processing_generation: ctx.processingGeneration, source_message_id: ctx.sourceMessageId,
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

  test("a retry is byte-identical apart from the preparation timestamp and updates an existing preparation by revision", () => {
    const first = runScript("0");
    const second = runScript("0");
    expect(second.batch.client_mutation_id).toBe(first.batch.client_mutation_id);
    expect(second.proposalId).toBe(first.proposalId);
    const retry = runScript("3").batch.ops.at(-1)!;
    expect(retry).toMatchObject({ kind: "update", expected_row_version: "3" });
    expect(retry.container_id).toBeUndefined();
    expect(createHash("sha256").update(JSON.stringify(first.batch.ops.slice(0, -1))).digest("hex"))
      .toBe(createHash("sha256").update(JSON.stringify(second.batch.ops.slice(0, -1))).digest("hex"));
  });
});
