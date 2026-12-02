import { nip19 } from "nostr-tools";
import { E1_ERROR_CODES, E1_MAX_INSTRUCTION_FUTURE_SKEW_SECONDS, E1Error, parseInstructionEvent } from "../crypto/workspace-e1.ts";
import type { WorkspaceE1BrokerCustody } from "../signing/workspace-e1-broker-ops";
import type { WorkspaceSubscriptionRecord } from "./types";
import { WorkspaceE1Dispatcher, type WorkspaceE1ModelRunner } from "./workspace-e1-dispatch";
import type { E1InstructionOutcome, WorkspaceE1ExecutionStore } from "./workspace-e1-execution-store";
import type { WorkspaceE1ExpectationStore } from "./workspace-e1-expectation-store";
import type { WorkspaceE1PendingInvites } from "./workspace-e1-pending-invite-store";
import { recoverPendingInvites } from "../signing/workspace-e1-invite-acceptance";
import { advanceE1PolicyChain } from "./workspace-e1-policy-chain";
import { E1TowerHttpError, WorkspaceE1NStackClient, type E1MinRefInstruction, type E1TowerContext } from "./workspace-e1-nstack-client";

/**
 * Encrypted (E1) branch of the existing Flight Deck subscription runtime (ENC-04 F1/F3, M1, M2, L1, L4).
 *
 * Runs inside the subscription's own poll/inbox/stream owner (no separate sync owner). It decides
 * the legacy gate per subscription, keeps the sticky expectation current from NStack state, installs
 * holder-lineage roll grants, and drains admitted min-refs into the ciphertext-only dispatcher with
 * bounded pages and executions. Only opaque identifiers and error codes are logged.
 */

export const E1_CAPABILITY = "workspace_e1_v1";
export const E1_PAGE_LIMIT = 100;
export const E1_MAX_PAGES_PER_POLL = 10;
export const E1_MAX_EXECUTIONS_PER_POLL = 1;
export const E1_MAX_ATTEMPTS = 3;
const PROBE_BACKOFF_MIN_MS = 2_000;
const PROBE_BACKOFF_MAX_MS = 60_000;

export type E1LegacyGate = "deliver" | "drop" | "hold";

export interface WorkspaceE1SubscriptionRuntimeDeps {
  expectations: WorkspaceE1ExpectationStore;
  store: WorkspaceE1ExecutionStore;
  custody: WorkspaceE1BrokerCustody;
  createClient?: (context: E1TowerContext) => WorkspaceE1NStackClient;
  createModelRunner: (subscription: WorkspaceSubscriptionRecord) => WorkspaceE1ModelRunner;
  withBotSecretKey: <T>(subscription: WorkspaceSubscriptionRecord, fn: (secretKey: Uint8Array) => Promise<T>) => Promise<T>;
  /** True when the restricted executor (isolated host, pinned Pi, configured model) can run; checked before any claim. */
  executorReady?: () => boolean;
  /** Durable out-of-band invite pins; recovery reposts exact RPs and installs the bot's own invite grant. */
  pendingInvites?: WorkspaceE1PendingInvites;
  /** Host gate for key installation (restricted-executor host ON, no native sessions). */
  custodyInstallAllowed?: () => boolean;
  nowSeconds?: () => number;
  nowMs?: () => number;
}

export type E1PollResult =
  | { status: "standard" }
  | { status: "refused"; reason: string }
  | { status: "encrypted"; dispatched: number; skipped: number };

const TERMINAL_TOWER_CODES: Record<string, E1InstructionOutcome> = {
  authority_changed: "authority_lost",
  stale_epoch: "authority_lost",
  plaintext_write_rejected: "invalid",
  invalid_e1_envelope: "invalid",
  idempotency_conflict: "invalid",
  unsupported_crypto_capability: "unsupported",
};

/** Definitive outcomes are terminal; custody-transient errors (missing key, stale local epoch) are not. */
function terminalOutcome(error: unknown): E1InstructionOutcome | null {
  if (error instanceof E1TowerHttpError) return TERMINAL_TOWER_CODES[error.code] ?? null;
  if (!(error instanceof E1Error)) return null;
  switch (error.code) {
    case E1_ERROR_CODES.INSTRUCTION_STALE: return "expired";
    case E1_ERROR_CODES.AUTHORITY_CHANGED: return "authority_lost";
    case E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY: return "unsupported";
    case E1_ERROR_CODES.INVALID_E1_ENVELOPE:
    case E1_ERROR_CODES.IDEMPOTENCY_CONFLICT:
      return "invalid";
    default: return null;
  }
}

function isCustodyTransient(error: unknown): boolean {
  return error instanceof E1Error && (error.code === E1_ERROR_CODES.MISSING_EPOCH_KEY || error.code === E1_ERROR_CODES.STALE_EPOCH);
}

function errorCode(error: unknown): string {
  return error instanceof E1Error || error instanceof E1TowerHttpError ? error.code : "e1_dispatch_error";
}

interface ProbeState { mode: "standard" | "unknown"; failures: number; nextProbeAtMs: number }

export class WorkspaceE1SubscriptionRuntime {
  private readonly probes = new Map<string, ProbeState>();
  /** In-memory page continuation per subscription; never persisted (the claim store is the dedup authority). */
  private readonly continuations = new Map<string, string>();
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: WorkspaceE1SubscriptionRuntimeDeps) {}

  /**
   * Legacy (plaintext-shaped) dispatch gate: encrypted workspaces drop legacy events; workspaces whose
   * E1 status is not positively standard hold them (no hydrate, no cursor advance) until known.
   */
  legacyGate(record: Pick<WorkspaceSubscriptionRecord, "subscriptionId" | "workspaceId">): E1LegacyGate {
    if (this.deps.expectations.isEncryptedExpected(record.workspaceId)) return "drop";
    return this.probes.get(record.subscriptionId)?.mode === "standard" ? "deliver" : "hold";
  }

  /** Reconnect: forget the probe result and page continuation so state is re-read. */
  resetProbe(subscriptionId: string): void {
    this.probes.delete(subscriptionId);
    this.continuations.delete(subscriptionId);
  }

  async poll(record: WorkspaceSubscriptionRecord, context: E1TowerContext): Promise<E1PollResult> {
    const workspaceId = record.workspaceId?.trim();
    if (!workspaceId) return { status: "refused", reason: "e1_workspace_missing" };
    if (this.inFlight.has(record.subscriptionId)) return { status: "refused", reason: "e1_poll_in_flight" };
    this.inFlight.add(record.subscriptionId);
    try {
      const client = this.deps.createClient?.(context) ?? new WorkspaceE1NStackClient(context);
      const expected = this.deps.expectations.isEncryptedExpected(workspaceId);
      if (!expected) {
        const probe = this.probes.get(record.subscriptionId);
        if (probe?.mode === "standard") return { status: "standard" };
        if (probe && this.nowMs() < probe.nextProbeAtMs) return { status: "refused", reason: "e1_probe_backoff" };
        const capabilityResult = await this.probeCapability(record.subscriptionId, client);
        if (capabilityResult) return capabilityResult;
      }
      let state;
      try {
        state = await client.getEncryptionState(workspaceId);
      } catch (error) {
        if (!expected) this.markUnknown(record.subscriptionId);
        return { status: "refused", reason: error instanceof E1TowerHttpError ? error.code : "e1_state_unavailable" };
      }
      const observation = this.deps.expectations.observeServerState(workspaceId, state);
      if (observation.status === "standard") {
        this.probes.set(record.subscriptionId, { mode: "standard", failures: 0, nextProbeAtMs: 0 });
        return { status: "standard" };
      }
      if (observation.status === "conflict") {
        console.warn(`[workspace-e1] subscription=${record.subscriptionId} workspace=${workspaceId} refused: ${observation.reason}`);
        return { status: "refused", reason: observation.reason };
      }
      const botPubkeyHex = this.botPubkey(record);
      if (!botPubkeyHex) return { status: "refused", reason: "invalid_bot_identity" };
      if (this.deps.pendingInvites) {
        await recoverPendingInvites({
          pendingInvites: this.deps.pendingInvites,
          custody: this.deps.custody,
          expectations: this.deps.expectations,
          client,
          workspaceId,
          botPubkeyHex,
          ownerNpub: record.managedByNpub ?? "",
          installAllowed: this.deps.custodyInstallAllowed?.() ?? false,
          withBotSecretKey: (fn) => this.deps.withBotSecretKey(record, fn),
        }).catch((error) => console.warn(`[workspace-e1] subscription=${record.subscriptionId} invite recovery failed: ${errorCode(error)}`));
      }
      // Custody follows the signed chain even while paused, so a fence is held before any later resume.
      await this.followPolicyChain(record, client, workspaceId, botPubkeyHex, state);
      if (observation.expectation.observed_mode !== "encrypted_active") return { status: "refused", reason: "encrypted_paused" };
      if (this.deps.executorReady && !this.deps.executorReady()) return { status: "refused", reason: "e1_executor_unavailable" };
      return await this.drain(record, client, workspaceId, botPubkeyHex);
    } finally {
      this.inFlight.delete(record.subscriptionId);
    }
  }

  /** M1: only a published capability list without `workspace_e1_v1` proves standard. */
  private async probeCapability(subscriptionId: string, client: WorkspaceE1NStackClient): Promise<E1PollResult | null> {
    let capabilities: string[] | null;
    try {
      capabilities = await client.getServiceCapabilities();
    } catch (error) {
      this.markUnknown(subscriptionId);
      return { status: "refused", reason: error instanceof E1TowerHttpError ? error.code : "e1_capability_unavailable" };
    }
    if (capabilities === null) {
      this.markUnknown(subscriptionId);
      return { status: "refused", reason: "e1_capability_unknown" };
    }
    if (!capabilities.includes(E1_CAPABILITY)) {
      this.probes.set(subscriptionId, { mode: "standard", failures: 0, nextProbeAtMs: 0 });
      return { status: "standard" };
    }
    return null;
  }

  /** L4: unknown status probes again only after a bounded exponential backoff. */
  private markUnknown(subscriptionId: string): void {
    const failures = (this.probes.get(subscriptionId)?.failures ?? 0) + 1;
    const delay = Math.min(PROBE_BACKOFF_MAX_MS, PROBE_BACKOFF_MIN_MS * 2 ** (failures - 1));
    this.probes.set(subscriptionId, { mode: "unknown", failures, nextProbeAtMs: this.nowMs() + delay });
  }

  /**
   * Policy catch-up: when NStack's head is ahead of custody (a same-epoch fence or pause, or an epoch
   * roll), walk the signed chain one generation at a time. Custody verifies each step against its
   * own pinned head (no trust input, no raw key leaves custody) and persists protected state; the
   * verified pins then advance.
   */
  private async followPolicyChain(record: WorkspaceSubscriptionRecord, client: WorkspaceE1NStackClient, workspaceId: string, botPubkeyHex: string, state: { active_epoch: number | null; policy_generation: number | null }): Promise<void> {
    const status = this.deps.custody.getStatus(botPubkeyHex, workspaceId);
    if (status.lock_state === "locked" || status.active_epoch < 1) return;
    const behind = (state.active_epoch ?? 0) > status.active_epoch || (state.policy_generation ?? 0) > status.policy_generation;
    if (!behind) return;
    try {
      const events = await client.getEncryptionStateEvents(workspaceId);
      const result = await advanceE1PolicyChain({
        custody: this.deps.custody, workspaceId, botPubkeyHex, policies: events.policies, epochs: events.epochs,
        loadGrants: () => client.listRecipientGrants(workspaceId),
        withBotSecretKey: (fn) => this.deps.withBotSecretKey(record, fn),
      });
      if (result.error) console.warn(`[workspace-e1] subscription=${record.subscriptionId} policy catch-up stopped: ${errorCode(result.error)}`);
      const after = this.deps.custody.getStatus(botPubkeyHex, workspaceId);
      if (result.advanced > 0 && result.headPolicyEventId && (after.mode === "encrypted_active" || after.mode === "encrypted_paused")) {
        this.deps.expectations.markVerified({
          workspace_uuid: workspaceId, mode: after.mode, policy_generation: after.policy_generation,
          policy_event_id: result.headPolicyEventId, active_epoch: after.active_epoch,
        });
      }
    } catch (error) {
      console.warn(`[workspace-e1] subscription=${record.subscriptionId} policy catch-up failed: ${errorCode(error)}`);
    }
  }

  /**
   * Bounded drain with an in-memory continuation. The continuation advances past a page only when
   * every item on it is settled or attempted this poll, so a budget stop never skips an item; it
   * resets to the start after a full sweep, a non-advancing cursor or any page error.
   */
  private async drain(record: WorkspaceSubscriptionRecord, client: WorkspaceE1NStackClient, workspaceId: string, botPubkeyHex: string): Promise<E1PollResult> {
    const subscriptionId = record.subscriptionId;
    const dispatcher = new WorkspaceE1Dispatcher({
      custody: this.deps.custody,
      store: this.deps.store,
      transport: client,
      modelRunner: this.deps.createModelRunner(record),
      withBotSecretKey: (_botPubkeyHex, fn) => this.deps.withBotSecretKey(record, fn),
      nowSeconds: this.deps.nowSeconds,
    });
    let cursor: string | null = this.continuations.get(subscriptionId) ?? null;
    let executed = 0;
    let dispatched = 0;
    let skipped = 0;
    for (let pages = 0; pages < E1_MAX_PAGES_PER_POLL; pages += 1) {
      let page;
      try {
        page = await client.listAdmittedInstructionsPage(workspaceId, { limit: E1_PAGE_LIMIT, cursor });
      } catch (error) {
        this.continuations.delete(subscriptionId);
        return { status: "refused", reason: error instanceof E1TowerHttpError ? error.code : "e1_inbox_unavailable" };
      }
      let pageComplete = true;
      for (const item of page.instructions) {
        if (this.isSettled(workspaceId, item)) {
          skipped += 1;
          continue;
        }
        if (this.isExpired(item)) {
          this.deps.store.recordInstructionOutcome(workspaceId, item.instruction_uuid, "expired");
          skipped += 1;
          continue;
        }
        if (executed >= E1_MAX_EXECUTIONS_PER_POLL) {
          pageComplete = false;
          break;
        }
        executed += 1;
        dispatched += 1;
        await this.dispatchOne(record, dispatcher, workspaceId, botPubkeyHex, item);
      }
      if (!pageComplete) {
        // Resume from this page's request cursor so its unprocessed items are seen next poll.
        if (cursor) this.continuations.set(subscriptionId, cursor);
        else this.continuations.delete(subscriptionId);
        break;
      }
      if (!page.next_cursor || page.next_cursor === cursor) {
        this.continuations.delete(subscriptionId);
        break;
      }
      cursor = page.next_cursor;
      this.continuations.set(subscriptionId, cursor);
    }
    return { status: "encrypted", dispatched, skipped };
  }

  private async dispatchOne(record: WorkspaceSubscriptionRecord, dispatcher: WorkspaceE1Dispatcher, workspaceId: string, botPubkeyHex: string, item: E1MinRefInstruction): Promise<void> {
    try {
      const outcome = await dispatcher.dispatchOpaqueRef({ botPubkeyHex, ref: this.toRef(workspaceId, item) });
      if (outcome.status === "uncertain") this.deps.store.recordInstructionOutcome(workspaceId, item.instruction_uuid, "uncertain");
    } catch (error) {
      const terminal = terminalOutcome(error);
      if (terminal) {
        this.deps.store.recordInstructionOutcome(workspaceId, item.instruction_uuid, terminal);
      } else if (!isCustodyTransient(error)) {
        // Bounded retries; an unreceipted prepared reply becomes uncertain (never blindly resent).
        const attempts = this.deps.store.recordInstructionAttempt(workspaceId, item.instruction_uuid);
        if (attempts >= E1_MAX_ATTEMPTS) {
          const outcome = this.deps.store.hasPendingEffect(workspaceId, item.instruction_uuid) ? "uncertain" : "failed";
          this.deps.store.recordInstructionOutcome(workspaceId, item.instruction_uuid, outcome);
        }
      }
      console.warn(`[workspace-e1] subscription=${record.subscriptionId} instruction=${item.instruction_uuid} not executed: ${errorCode(error)}`);
    }
  }

  private isSettled(workspaceId: string, item: E1MinRefInstruction): boolean {
    if (this.deps.store.getInstructionOutcome(workspaceId, item.instruction_uuid)) return true;
    return this.deps.store.getClaim(workspaceId, item.instruction_uuid)?.state === "completed";
  }

  /** Client-side expiry from the signed I (never server metadata), beyond the allowed clock skew. */
  private isExpired(item: E1MinRefInstruction): boolean {
    try {
      const expires = Number(parseInstructionEvent(item.i_event).expires_seconds);
      return Number.isFinite(expires) && expires + E1_MAX_INSTRUCTION_FUTURE_SKEW_SECONDS < this.nowSeconds();
    } catch {
      return false; // a malformed I is refused by the verifier with a typed outcome
    }
  }

  private botPubkey(record: WorkspaceSubscriptionRecord): string | null {
    try {
      const decoded = nip19.decode(record.botNpub);
      return decoded.type === "npub" ? decoded.data : null;
    } catch {
      return null;
    }
  }

  private nowSeconds(): number {
    return this.deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  }

  private nowMs(): number {
    return this.deps.nowMs?.() ?? Date.now();
  }

  private toRef(workspaceId: string, item: E1MinRefInstruction) {
    const expires = Number(parseInstructionEvent(item.i_event).expires_seconds);
    return {
      workspace_uuid: workspaceId,
      family: item.family,
      record_uuid: item.record_id,
      revision_write_uuid: item.revision_write_uuid,
      channel_uuid: item.channel_id,
      thread_uuid: item.thread_id ?? "",
      content_digest: item.content_digest,
      m_event: item.m_event,
      i_event: item.i_event,
      container_b64url: null,
      storage_object_id: item.container_ref?.storage_object_id ?? null,
      expires_seconds: Number.isFinite(expires) ? expires : 0,
    };
  }
}
