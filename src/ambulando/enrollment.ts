import { canonicalJson } from "./canonical-json";
import type { BackendConnectionStore } from "../agent-chat/backend-connection-store";
import type { AgentDefinitionStore } from "../agent-chat/agent-definition-store";
import type {
  SigningPolicyRegistry,
  SigningPolicyDraft,
} from "../signing/signing-policy-registry";
import {
  normalizeTowerTransport,
  type TowerTransportConfig,
} from "../agent-chat/tower-transport-config";
import {
  AppDataError,
  npub,
  object,
  type JsonRecord,
} from "../app-data/client";
import {
  AppConsumerConfigurationStore,
  configurationKey,
  validateConfiguration,
  type AppConsumerConfiguration,
} from "./host-store";
import type { AppConsumerHost } from "./host";
import { nameUuid } from "./stable-id";
import { sha256 } from "./message-source";

interface EnrollmentPlan {
  contract: "ambulando-consumer-enrollment-v1";
  ownerNpub: string;
  configuration: AppConsumerConfiguration;
  workspaceOwnerNpub: string;
  transport: TowerTransportConfig;
  expectedBackend: string | null;
  policyId: string;
  expectedPolicyRevision: number;
  expectedConfiguration: string | null;
  expectedConfigurationRevision: number;
  expiresAt: string;
}
function publicBackend(
  record: import("../agent-chat/types").BackendConnectionRecord | null,
): string | null {
  return record
    ? JSON.stringify([
        record.backendConnectionId,
        record.managedByNpub,
        record.backendBaseUrl,
        record.serviceNpub,
        record.transport ?? null,
      ])
    : null;
}
export class AppConsumerEnrollment {
  constructor(
    private readonly connections: BackendConnectionStore,
    private readonly profiles: AgentDefinitionStore,
    private readonly policies: SigningPolicyRegistry,
    private readonly configurations: AppConsumerConfigurationStore,
    private readonly host: () => AppConsumerHost | null,
  ) {}
  plan(
    owner: string,
    input: JsonRecord,
  ): {
    plan: EnrollmentPlan;
    planSha256: string;
    planCanonicalJson: string;
    changes: JsonRecord;
  } {
    const value = structuredClone(
      object(input.configuration),
    ) as unknown as AppConsumerConfiguration;
    if (value.ownerNpub !== owner)
      throw new AppDataError("enrollment_owner_mismatch");
    const profile = this.profiles.getByAgentId(value.profileId);
    if (
      !profile ||
      profile.managedByNpub !== owner ||
      profile.botNpub !== value.binding.signerNpub ||
      !profile.enabled ||
      profile.archived
    )
      throw new AppDataError("enrollment_profile_unavailable");
    const existing = this.connections
      .listAvailableForManagerNpub(owner)
      .find(
        (record) =>
          record.backendBaseUrl === value.binding.origin &&
          record.serviceNpub === value.binding.serviceNpub,
      );
    if (!value.binding.connectionId)
      value.binding.connectionId =
        existing?.backendConnectionId ??
        nameUuid(
          `ambulando.autopilot-backend.v1|${owner}|${value.binding.origin}|${value.binding.serviceNpub}`,
        );
    validateConfiguration(value);
    const backend = this.connections.getById(value.binding.connectionId);
    if (
      backend &&
      !this.connections
        .listAvailableForManagerNpub(owner)
        .some(
          (record) =>
            record.backendConnectionId === backend.backendConnectionId,
        )
    )
      throw new AppDataError("enrollment_backend_unavailable");
    if (
      backend &&
      (backend.backendBaseUrl !== value.binding.origin ||
        backend.serviceNpub !== value.binding.serviceNpub)
    )
      throw new AppDataError("enrollment_backend_mismatch");
    const transport = normalizeTowerTransport(
      input.transport ??
        backend?.transport ?? {
          mode: "https",
          httpsEndpoint: value.binding.origin,
          fipsEndpoint: null,
          expectedServiceNpub: value.binding.serviceNpub,
        },
      value.binding.origin,
    );
    if (
      (transport.mode === "https"
        ? transport.httpsEndpoint
        : transport.fipsEndpoint) !== value.binding.origin ||
      transport.expectedServiceNpub !== value.binding.serviceNpub
    )
      throw new AppDataError("enrollment_transport_mismatch");
    const policyId = `app-consumer-${sha256(JSON.stringify([owner, value.profileId, value.binding.workspaceId, value.binding.appNpub, value.binding.origin, value.binding.channelId])).slice(0, 32)}`;
    const prior = this.configurations.get(value.subscriptionId);
    if (prior && prior.ownerNpub !== owner)
      throw new AppDataError("enrollment_subscription_unavailable");
    const plan: EnrollmentPlan = {
      contract: "ambulando-consumer-enrollment-v1",
      ownerNpub: owner,
      configuration: value,
      workspaceOwnerNpub: npub(input.workspaceOwnerNpub),
      transport,
      expectedBackend: publicBackend(backend),
      policyId,
      expectedPolicyRevision: this.policies.get(policyId)?.revision ?? 0,
      expectedConfiguration: prior ? JSON.stringify(prior) : null,
      expectedConfigurationRevision: this.configurations.revision(
        value.subscriptionId,
      ),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    return {
      plan,
      planSha256: sha256(canonicalJson(plan)),
      planCanonicalJson: canonicalJson(plan),
      changes: {
        backend: backend
          ? "reuse approved connection"
          : "create exact private managed connection",
        signing: {
          scope: "workspace_app",
          profileId: value.profileId,
          origin: value.binding.origin,
          workspaceId: value.binding.workspaceId,
          appNpub: value.binding.appNpub,
          enforcement:
            "Current NStack actor/resource ACL; app-data routes have no channel cryptographic restriction",
        },
        consumer: {
          channelId: value.binding.channelId,
          serviceNpub: value.binding.serviceNpub,
          signerNpub: value.binding.signerNpub,
          rosterId: value.rosterId,
        },
        schemaInstallation: false,
        recipientInboxGrant: false,
        enabled: value.enabled,
      },
    };
  }
  approve(owner: string, body: JsonRecord): JsonRecord {
    let publicPlan = body.plan;
    if (body.planCanonicalJson !== undefined) {
      if (typeof body.planCanonicalJson !== "string")
        throw new AppDataError("enrollment_canonical_plan_invalid");
      const parsed = object(JSON.parse(body.planCanonicalJson));
      if (
        canonicalJson(parsed) !== body.planCanonicalJson ||
        (body.plan !== undefined &&
          canonicalJson(body.plan) !== body.planCanonicalJson)
      )
        throw new AppDataError("enrollment_canonical_plan_mismatch");
      publicPlan = parsed;
    }
    const plan = object(publicPlan) as unknown as EnrollmentPlan,
      hash = String(body.planSha256);
    if (
      body.approve !== true ||
      plan.contract !== "ambulando-consumer-enrollment-v1" ||
      plan.ownerNpub !== owner ||
      sha256(canonicalJson(plan)) !== hash
    )
      throw new AppDataError("enrollment_approval_mismatch");
    validateConfiguration(plan.configuration);
    const value = plan.configuration;
    const candidate = this.plan(owner, {
      configuration: value,
      workspaceOwnerNpub: plan.workspaceOwnerNpub,
      transport: plan.transport,
    }).plan;
    if (candidate.policyId !== plan.policyId || value.ownerNpub !== owner)
      throw new AppDataError("enrollment_approval_mismatch");
    const policy = this.policies.get(plan.policyId),
      configuration = this.configurations.get(value.subscriptionId);
    const desired: SigningPolicyDraft = {
      id: plan.policyId,
      name: "Approved Ambulando consumer",
      description:
        "Owner-approved exact backend, profile, workspace and application data binding.",
      enabled: true,
      operations: ["nip98.sign"],
      eventKinds: [27235],
      nostrKindRules: [],
      nip98Targets: [],
      appDataBindings: [
        {
          workspaceId: value.binding.workspaceId,
          appNpub: value.binding.appNpub,
          origin: value.binding.origin,
        },
      ],
      assignments: {
        profileIds: [value.profileId],
        workspaceIds: [value.binding.workspaceId],
      },
    };
    const samePolicy =
      policy?.enabled === true &&
      JSON.stringify(policy.appDataBindings) ===
        JSON.stringify(desired.appDataBindings) &&
      JSON.stringify(policy.assignments) ===
        JSON.stringify(desired.assignments) &&
      JSON.stringify(policy.operations) ===
        JSON.stringify(desired.operations) &&
      JSON.stringify(policy.eventKinds) ===
        JSON.stringify(desired.eventKinds) &&
      policy.nostrKindRules.length === 0 &&
      policy.nip98Targets.length === 0;
    const operationId = nameUuid(`ambulando.approval.v1|${owner}|${hash}`);
    if (
      this.configurations.approved(owner, hash) ||
      this.configurations.replay(value.subscriptionId, operationId, hash)
    ) {
      if (
        !samePolicy ||
        !configuration ||
        configurationKey(configuration) !== configurationKey(value)
      )
        throw new AppDataError("enrollment_approval_revoked");
      this.configurations.recordApproval(owner, hash);
      return {
        approved: true,
        replayed: true,
        revision: this.configurations.revision(value.subscriptionId),
        status: this.host()?.status(value.subscriptionId),
      };
    }
    if (
      Date.parse(plan.expiresAt) < Date.now() ||
      Date.parse(plan.expiresAt) > Date.now() + 600_000 ||
      !Number.isFinite(Date.parse(plan.expiresAt))
    )
      throw new AppDataError("enrollment_plan_expired");
    if (
      publicBackend(this.connections.getById(value.binding.connectionId)) !==
        plan.expectedBackend &&
      !(
        plan.expectedBackend === null &&
        this.connections.getById(value.binding.connectionId)?.managedByNpub ===
          owner &&
        candidate.expectedBackend !== null &&
        JSON.stringify(
          this.connections.getById(value.binding.connectionId)?.transport,
        ) === JSON.stringify(plan.transport)
      )
    )
      throw new AppDataError("enrollment_backend_changed");
    if ((policy?.revision ?? 0) !== plan.expectedPolicyRevision && !samePolicy)
      throw new AppDataError("enrollment_policy_changed");
    if (
      this.configurations.revision(value.subscriptionId) !==
      plan.expectedConfigurationRevision
    )
      throw new AppDataError("enrollment_configuration_changed");
    if (!this.connections.getById(value.binding.connectionId)) {
      const connection = this.connections.createDefault({
        managedByNpub: owner,
        backendBaseUrl: value.binding.origin,
        serviceNpub: value.binding.serviceNpub,
      });
      this.connections.save({
        ...connection,
        backendConnectionId: value.binding.connectionId,
        transport: plan.transport,
      });
    }
    if (!samePolicy) {
      if (policy) this.policies.update(plan.policyId, desired, owner);
      else this.policies.create(desired, owner);
    }
    const host = this.host();
    if (!host) throw new AppDataError("consumer_host_unavailable");
    host.configure(value, plan.workspaceOwnerNpub, {
      expectedRevision: plan.expectedConfigurationRevision,
      operationId,
      payload: hash,
    });
    this.configurations.recordApproval(owner, hash);
    return {
      approved: true,
      replayed: false,
      revision: this.configurations.revision(value.subscriptionId),
      status: host.status(value.subscriptionId),
    };
  }
}
