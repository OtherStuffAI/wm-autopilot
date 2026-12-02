import type { Event } from "nostr-tools";
import { parseEpochManifestEvent, parsePolicyManifestEvent } from "../crypto/workspace-e1.ts";
import type { WorkspaceE1BrokerCustody } from "../signing/workspace-e1-broker-ops";

/**
 * Advances custody along NStack's ordered signed policy chain, one generation at a time from the
 * custody-verified head (ENC-12 finding 4).
 *
 * Custody verifies every step against its own pinned head (`previous_policy_digest`, bound epoch,
 * active-key proof), so a missing generation, a forged step or an equivocating chain stops the walk
 * and nothing past it is applied. Each step goes one of two ways:
 * - Same epoch (fence/pause), or a new epoch whose key custody already holds: a policy update.
 * - A new epoch whose key custody lacks: the bot's roll grant, installed against exactly that step.
 */
export interface E1PolicyChainInput {
  custody: WorkspaceE1BrokerCustody;
  workspaceId: string;
  botPubkeyHex: string;
  /** NStack `GET /encryption/state` `policies` (any order; generations at or below custody's head are ignored). */
  policies: readonly Event[];
  epochs: readonly Event[];
  loadGrants: () => Promise<Event[]>;
  withBotSecretKey: <T>(fn: (secretKey: Uint8Array) => Promise<T>) => Promise<T>;
}

export interface E1PolicyChainResult {
  /** Generations custody advanced by in this walk. */
  advanced: number;
  /** Id of the last policy custody verified in this walk, or null when nothing was applied. */
  headPolicyEventId: string | null;
  /** The custody refusal that stopped the walk early, if any (steps before it stay applied). */
  error: unknown;
}

export async function advanceE1PolicyChain(input: E1PolicyChainInput): Promise<E1PolicyChainResult> {
  const { custody, workspaceId, botPubkeyHex } = input;
  const start = custody.getStatus(botPubkeyHex, workspaceId);
  if (start.lock_state === "locked" || start.active_epoch < 1) return { advanced: 0, headPolicyEventId: null, error: null };
  // Unparseable entries are dropped; the no-gap rule below then stops the walk at that generation.
  const steps = input.policies
    .flatMap((event) => {
      try {
        return [{ event, manifest: parsePolicyManifestEvent(event) }];
      } catch {
        return [];
      }
    })
    .filter((step) => step.manifest.workspace_uuid === workspaceId && Number(step.manifest.generation) > start.policy_generation)
    .sort((a, b) => Number(a.manifest.generation) - Number(b.manifest.generation));
  let headPolicyEventId: string | null = null;
  let grants: Event[] | null = null;
  let error: unknown = null;
  for (const step of steps) {
    const status = custody.getStatus(botPubkeyHex, workspaceId);
    // Never skip a generation: custody must verify each step against the step before it.
    if (Number(step.manifest.generation) !== status.policy_generation + 1) break;
    const epoch = step.manifest.active_epoch;
    const advancesEpoch = Number(epoch) > status.active_epoch;
    if (advancesEpoch && !status.held_epochs.includes(epoch)) {
      grants ??= await input.loadGrants();
      let installed = false;
      for (const grantEvent of grants) {
        try {
          await input.withBotSecretKey(async (botSecretKey) => await custody.installWorkspaceGrant({
            botPubkeyHex, botSecretKey, grantEvent, epochEvents: [...input.epochs], policyEvent: step.event, boundWorkspaceId: workspaceId,
          }));
          installed = true;
          break;
        } catch {
          // Not the roll grant for this step (or not yet verifiable); the keyring refused it without installing.
        }
      }
      if (!installed) break;
    } else {
      try {
        await custody.applyPolicyUpdate({
          botPubkeyHex, workspaceUuid: workspaceId, policyEvent: step.event, boundWorkspaceId: workspaceId,
          epochEvent: advancesEpoch ? input.epochs.find((event) => parseEpochManifestEvent(event).epoch === epoch) : undefined,
        });
      } catch (refusal) {
        error = refusal;
        break;
      }
    }
    headPolicyEventId = step.event.id;
  }
  const after = custody.getStatus(botPubkeyHex, workspaceId);
  return { advanced: Math.max(0, after.policy_generation - start.policy_generation), headPolicyEventId, error };
}
