import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInstructionManifestJ, bytesToHex, parseInstructionEvent, randomUuidV4, signE1Event } from "../crypto/workspace-e1.ts";
import { WorkspaceE1BrokerCustody } from "../signing/workspace-e1-broker-ops.ts";
import { WorkspaceE1ExecutionStore } from "./workspace-e1-execution-store";
import { WorkspaceE1ExpectationStore } from "./workspace-e1-expectation-store";
import { WorkspaceE1NStackClient, type E1TowerContext } from "./workspace-e1-nstack-client";
import { WorkspaceE1SubscriptionRuntime } from "./workspace-e1-subscription-runtime";
import type { E1AuthorityCheckContext, WorkspaceE1ModelRunner } from "./workspace-e1-dispatch";
import {
  BOT_NPUB, BOT_PK, BOT_SK, CHAN_ID, OWNER_NPUB, OWNER_PK, OWNER_SK, SCOPE_ID, WS_ID,
  admitOwnerMessage, createOwnerMentionMessage, createOwnerWorkspace, publishPolicyChange, startNStackDouble,
} from "./workspace-e1-runtime.test-helper";

/**
 * ENC04 / M2-6 F.6b: an instruction admitted at policy generation N must not run once the workspace policy has moved past N
 * (e.g. a key roll). It is refused before any claim (authority_lost): no model call, no reply. A fresh instruction at the
 * current generation and an explicit same-author resend ("Ask again", I[17] = current generation) still run.
 * Real runtime pieces: subscription runtime, NStack client (NIP-98 HTTP to an in-test NStack double), broker custody,
 * execution store; only the model is a stub. No server, MCP, broker or bootstrap modules are imported.
 */

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function buildRuntime(opts: { onInference?: () => Promise<void> | void } = {}) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const owner = await createOwnerWorkspace(nowSeconds);
  const nstack = startNStackDouble({ policyEventId: owner.init.policyEvent.id, members: [OWNER_PK, BOT_PK] });
  cleanups.push(nstack.stop);
  nstack.state.epochs = [owner.init.epochEvent];
  nstack.state.policyEvent = owner.init.policyEvent;
  nstack.state.policies = [owner.init.policyEvent];
  const dataDir = mkdtempSync(join(tmpdir(), "e1-stale-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const expectations = new WorkspaceE1ExpectationStore(join(dataDir, "workspace-e1.db"));
  const store = new WorkspaceE1ExecutionStore(join(dataDir, "workspace-e1.db"));
  cleanups.push(() => { expectations.close(); store.close(); });

  const custody = new WorkspaceE1BrokerCustody({ processIsolated: false });
  const proof = await custody.signRecipientProof({
    botPubkeyHex: BOT_PK, botSecretKey: new Uint8Array(BOT_SK), anchorEvent: owner.invite.anchorEvent,
    inviteSecretHex: bytesToHex(owner.invite.inviteSecret!), nowSeconds,
  });
  const granted = await owner.ownerRing.issueInviteKeyGrants({
    workspace_uuid: WS_ID, inviterSecretKey: OWNER_SK, anchorEvent: owner.invite.anchorEvent,
    recipientProofEvent: proof.event, inviteSecret: owner.invite.inviteSecret!,
  });
  await custody.installWorkspaceGrant({
    botPubkeyHex: BOT_PK, botSecretKey: new Uint8Array(BOT_SK), grantEvent: granted.grantEvents[0]!,
    epochEvents: [owner.init.epochEvent], policyEvent: owner.init.policyEvent,
    trust: {
      kind: "invite",
      pin: { inviter_pubkey: OWNER_PK, anchor_event_id: owner.invite.anchorEvent.id, key_commitment: JSON.parse(owner.init.epochEvent.content)[5] },
      anchorEvent: owner.invite.anchorEvent, recipientProofEvent: proof.event,
    },
  });

  const inferences: string[] = [];
  const runner: WorkspaceE1ModelRunner = {
    runInference: async (input) => {
      inferences.push(input.instruction_uuid ?? "");
      await opts.onInference?.();
      return { replyBody: "STUB-REPLY" };
    },
  };
  const towerContext: E1TowerContext = {
    backendBaseUrl: nstack.url, appNpub: OWNER_NPUB,
    botIdentity: { botNpub: BOT_NPUB, botPubkeyHex: BOT_PK, botSecret: new Uint8Array(BOT_SK) } as any,
  };
  const record = {
    subscriptionId: "sub-e1", workspaceId: WS_ID, towerServiceNpub: OWNER_NPUB, backendConnectionId: null, botNpub: BOT_NPUB,
    managedByNpub: OWNER_NPUB, backendBaseUrl: nstack.url, sourceAppNpub: OWNER_NPUB,
  } as any;
  const runtime = new WorkspaceE1SubscriptionRuntime({
    expectations, store, custody,
    createClient: (context) => new WorkspaceE1NStackClient({ ...context, backendConnectionId: null, subscriptionId: null }),
    custodyInstallAllowed: () => true,
    withBotSecretKey: async (_subscription, fn) => await fn(new Uint8Array(BOT_SK)),
    createModelRunner: () => runner,
  });
  const client = new WorkspaceE1NStackClient({ ...towerContext, backendConnectionId: null, subscriptionId: null } as any);
  return { owner, nstack, custody, store, runtime, record, towerContext, client, inferences, nowSeconds };
}
type Rt = Awaited<ReturnType<typeof buildRuntime>>;

/** A normal (non-recovery) key roll to a new epoch, as the web Encryption card does; NStack accepts it and serves the grants. */
async function rollPolicy(rt: Rt, opts: { grantBot?: boolean } = {}) {
  const prepared = await rt.owner.ownerRing.prepareEpochRotation({
    workspace_uuid: WS_ID, issuerSecretKey: OWNER_SK, recipientPubkeys: [BOT_PK], currentMemberPubkeys: [OWNER_PK, BOT_PK],
    membershipRevision: 1, compromiseRecovery: false, createdAt: rt.nowSeconds,
  });
  await rt.owner.ownerRing.commitPreparedPolicyChange({ workspace_uuid: WS_ID, candidate_id: prepared.candidate_id, acceptedPolicyEventId: prepared.candidate_id });
  publishPolicyChange(rt.nstack.state, { ...prepared, grantEvents: opts.grantBot === false ? [] : prepared.grantEvents });
  return prepared;
}

/** The owner's explicit "Ask again" resend of an earlier instruction: same content (M), I[17] = current generation, I[24] = parent. */
function admitResend(rt: Rt, original: Awaited<ReturnType<typeof createOwnerMentionMessage>>, policyGeneration: string) {
  const parent = parseInstructionEvent(original.iEvent);
  const instructionUuid = randomUuidV4();
  const iEvent = signE1Event("nstack-instruction-v2", buildInstructionManifestJ({
    ...parent, instruction_uuid: instructionUuid, operation_uuid: randomUuidV4(), policy_generation: policyGeneration,
    created_seconds: String(rt.nowSeconds), expires_seconds: String(rt.nowSeconds + 3600),
    parent_instruction_uuid: parent.instruction_uuid, trigger_revision: "",
  }), OWNER_SK, rt.nowSeconds);
  rt.nstack.state.instructions.push({
    instruction_uuid: instructionUuid, status: "admitted", family: "message", record_id: original.recordUuid,
    revision_write_uuid: original.revisionWriteUuid, channel_id: CHAN_ID, scope_id: SCOPE_ID, thread_id: null,
    content_digest: original.enc.contentDigest, author_pubkey: OWNER_PK, i_event: iEvent, m_event: original.mEvent,
    container_ref: { kind: "inline" },
  });
  return instructionUuid;
}

const mention = (rt: Rt, text: string) => createOwnerMentionMessage(rt.owner.ownerRing, `${text} @[PilotBot](mention:agent:${BOT_NPUB})`, rt.nowSeconds);
const authorityCtx = (rt: Rt, generation: string, overrides: Partial<E1AuthorityCheckContext> = {}): E1AuthorityCheckContext & { record: string } => ({
  phase: "pre_inference", workspace_uuid: WS_ID, family: "message", record_uuid: "", revision_write_uuid: "", channel_uuid: CHAN_ID,
  thread_uuid: "", author_pubkey: OWNER_PK, bot_pubkey: BOT_PK, instruction_uuid: randomUuidV4(), policy_generation: generation, epoch: "1",
  record: "", ...overrides,
});

describe("ENC04 stale admitted instruction (policy moved past the instruction generation)", () => {
  test("pre-roll instruction, roll (custody follows): refused before claim — authority_lost, no claim, no model call, no reply", async () => {
    const rt = await buildRuntime();
    const message = await mention(rt, "Before the roll");
    expect(message.enc.header.policy_generation).toBe("1");
    admitOwnerMessage(rt.nstack.state, message);
    await rollPolicy(rt);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect({
      outcome: rt.store.getInstructionOutcome(WS_ID, message.instructionUuid),
      claim: rt.store.getClaim(WS_ID, message.instructionUuid) !== null,
      inferences: rt.inferences.length, writes: rt.nstack.state.writes.length,
      custodyGeneration: rt.custody.getStatus(BOT_PK, WS_ID).policy_generation,
    }).toEqual({ outcome: "authority_lost", claim: false, inferences: 0, writes: 0, custodyGeneration: 2 });
  }, 30_000);

  test("pre-roll instruction, roll whose grant the bot has not received: never executed; refused before claim", async () => {
    const rt = await buildRuntime();
    const message = await mention(rt, "Before an ungranted roll");
    admitOwnerMessage(rt.nstack.state, message);
    await rollPolicy(rt, { grantBot: false });
    await rt.runtime.poll(rt.record, rt.towerContext);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect({
      outcome: rt.store.getInstructionOutcome(WS_ID, message.instructionUuid),
      claim: rt.store.getClaim(WS_ID, message.instructionUuid) !== null,
      inferences: rt.inferences.length, writes: rt.nstack.state.writes.length,
    }).toEqual({ outcome: "authority_lost", claim: false, inferences: 0, writes: 0 });
  }, 30_000);

  test("a fresh instruction at the current generation after the roll runs once with one reply", async () => {
    const rt = await buildRuntime();
    await rollPolicy(rt);
    const message = await mention(rt, "After the roll");
    expect(message.enc.header.policy_generation).toBe("2");
    admitOwnerMessage(rt.nstack.state, message);
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect({
      outcome: rt.store.getInstructionOutcome(WS_ID, message.instructionUuid),
      claim: rt.store.getClaim(WS_ID, message.instructionUuid) !== null,
      inferences: rt.inferences, writes: rt.nstack.state.writes.length,
      writeGeneration: JSON.parse(rt.nstack.state.writes[0]?.bodyText ?? "{}").expected_policy_generation,
    }).toEqual({ outcome: null, claim: true, inferences: [message.instructionUuid], writes: 1, writeGeneration: 2 });
  }, 30_000);

  test("an explicit same-author resend (Ask again) of pre-roll content at the current generation runs once", async () => {
    const rt = await buildRuntime();
    const original = await mention(rt, "Asked before the roll");
    // The original was admitted before the roll and has since settled; its content revision stays readable.
    admitOwnerMessage(rt.nstack.state, original);
    rt.nstack.state.instructions = [];
    await rollPolicy(rt);
    const resendUuid = admitResend(rt, original, "2");
    expect(await rt.runtime.poll(rt.record, rt.towerContext)).toMatchObject({ status: "encrypted", dispatched: 1 });
    expect({
      outcome: rt.store.getInstructionOutcome(WS_ID, resendUuid),
      inferences: rt.inferences, writes: rt.nstack.state.writes.length,
    }).toEqual({ outcome: null, inferences: [resendUuid], writes: 1 });
  }, 30_000);

  test("a resend signed before the roll (I[17] older than the current generation) is refused before claim", async () => {
    const rt = await buildRuntime();
    const original = await mention(rt, "Asked and resent before the roll");
    admitOwnerMessage(rt.nstack.state, original);
    rt.nstack.state.instructions = [];
    const oldResendUuid = admitResend(rt, original, "1");
    await rollPolicy(rt);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect({
      outcome: rt.store.getInstructionOutcome(WS_ID, oldResendUuid),
      claim: rt.store.getClaim(WS_ID, oldResendUuid) !== null,
      inferences: rt.inferences.length, writes: rt.nstack.state.writes.length,
    }).toEqual({ outcome: "authority_lost", claim: false, inferences: 0, writes: 0 });
  }, 30_000);

  test("a roll after the claim and before the reply effect: authority_lost, claim present, no reply", async () => {
    let rt!: Rt;
    rt = await buildRuntime({ onInference: async () => { await rollPolicy(rt); } });
    const message = await mention(rt, "Roll during inference");
    admitOwnerMessage(rt.nstack.state, message);
    await rt.runtime.poll(rt.record, rt.towerContext);
    expect({
      outcome: rt.store.getInstructionOutcome(WS_ID, message.instructionUuid),
      claim: rt.store.getClaim(WS_ID, message.instructionUuid) !== null,
      inferences: rt.inferences.length, writes: rt.nstack.state.writes.length,
    }).toEqual({ outcome: "authority_lost", claim: true, inferences: 1, writes: 0 });
  }, 30_000);

  test("checkCurrentAuthority: only the exact server generation passes; higher (rolled) and lower (rollback) refuse", async () => {
    const rt = await buildRuntime();
    const message = await mention(rt, "Authority probe");
    admitOwnerMessage(rt.nstack.state, message);
    const at = (generation: string, overrides: Partial<E1AuthorityCheckContext> = {}) => rt.client.checkCurrentAuthority(authorityCtx(rt, generation, {
      record_uuid: message.recordUuid, revision_write_uuid: message.revisionWriteUuid, ...overrides,
    }));
    expect(await at("1")).toBe(true);          // server 1 == I 1
    rt.nstack.state.policyGeneration = 2;
    expect(await at("1")).toBe(false);         // server moved past the instruction (roll)
    expect(await at("2")).toBe(true);          // current-generation instruction / resend
    expect(await at("3")).toBe(false);         // instruction claims a generation the server has not reached (rollback)
    expect(await at("2", { author_pubkey: BOT_PK.replace(/.$/, (c) => (c === "0" ? "1" : "0")) })).toBe(false); // non-member author
    rt.nstack.state.mode = "encrypted_paused";
    expect(await at("2")).toBe(false);         // not encrypted_active
  }, 30_000);
});
