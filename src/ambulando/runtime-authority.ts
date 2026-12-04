import {
  AppDataClient,
  AppDataError,
  decimal,
  object,
  type JsonRecord,
} from "../app-data/client";
import { sha256 } from "./message-source";
import { nip19 } from "nostr-tools";

export interface LocalRuntimeAuthority {
  installationId: string;
  serviceNpub: string;
  endpoint: string;
  agentNpub: string;
  profileId: string;
  managerNpub: string;
  enabled: boolean;
  canInstruct: (authorNpub: string) => boolean;
}
/** Remote metadata cannot enroll an agent. Compare approved rows to the actual local installation/profile. */
export class AmbulandoRuntimeAuthority {
  constructor(
    private readonly client: AppDataClient,
    private readonly local: () => LocalRuntimeAuthority | null,
    private readonly rosterId: string,
  ) {}
  directory(): Promise<JsonRecord[]> {
    return this.client.authority();
  }
  async target(): Promise<void> {
    await this.binding();
  }
  async binding(): Promise<{
    roster: JsonRecord;
    connection: JsonRecord;
    producer: JsonRecord;
    actorId: string;
  }> {
    const local = this.local();
    const b = this.client.binding;
    if (!local?.enabled || local.agentNpub !== b.signerNpub || !local.profileId)
      throw new AppDataError("runtime_profile_unavailable");
    const decoded = nip19.decode(local.serviceNpub);
    if (
      decoded.type !== "npub" ||
      local.installationId !== `autopilot_${sha256(decoded.data).slice(0, 32)}`
    )
      throw new AppDataError("runtime_installation_mismatch");
    const directory = await this.directory();
    const actor = directory.find(
      (member) => member.npub === local.agentNpub && member.kind === "agent",
    );
    const manager = directory.find(
      (member) => member.npub === local.managerNpub,
    );
    if (!actor || !manager)
      throw new AppDataError("runtime_membership_removed");
    const roster = await this.client.row("workspace_agents", this.rosterId);
    const connection = await this.client.row(
      "autopilot_connections",
      String(roster.connection_id),
    );
    for (const row of [roster, connection]) {
      if (
        row.deleted_at != null ||
        row.archived_at != null ||
        row.created_by_actor_id !== manager.actor_id ||
        row.updated_by_actor_id !== manager.actor_id
      )
        throw new AppDataError("runtime_manager_provenance_invalid");
    }
    if (
      roster.container_id !== connection.container_id ||
      (b.channelId && roster.container_id !== b.channelId) ||
      roster.agent_npub !== local.agentNpub ||
      roster.runtime_actor_npub !== local.agentNpub ||
      roster.runtime_service_npub !== local.serviceNpub ||
      roster.runtime_installation_id !== local.installationId ||
      roster.runtime_endpoint_url !== local.endpoint ||
      connection.service_npub !== local.serviceNpub ||
      connection.endpoint_url !== local.endpoint ||
      connection.enabled !== true ||
      decimal(roster.binding_revision) === "0"
    )
      throw new AppDataError("runtime_binding_invalid");
    const graph = await this.client.request("GET", "/resources/graph");
    if (
      graph.workspace_id !== b.workspaceId ||
      graph.app_npub !== b.appNpub ||
      !Array.isArray(graph.resources)
    )
      throw new AppDataError("runtime_graph_invalid");
    const resources = graph.resources.map(object);
    for (const row of [roster, connection]) {
      const container = resources.find(
        (resource) => resource.id === row.container_id,
      );
      if (!container || container.owner_actor_id !== manager.actor_id)
        throw new AppDataError("runtime_manager_authority_unverifiable");
    }
    const producer = resources.find(
      (resource) => resource.id === roster.producer_resource_id,
    );
    if (
      !producer ||
      producer.parent_resource_id !== roster.container_id ||
      producer.owner_actor_id !== manager.actor_id ||
      object(producer.effective_permissions).manage !== true ||
      !Array.isArray(producer.inherit_permissions) ||
      producer.inherit_permissions.some((permission) => permission !== "read")
    )
      throw new AppDataError("runtime_producer_resource_invalid");
    const grants = await this.client.request(
      "GET",
      `/resources/${producer.id}/grants`,
    );
    if (
      !Array.isArray(grants.grants) ||
      object(grants.resource).id !== producer.id ||
      grants.grants
        .map(object)
        .some(
          (grant) =>
            (grant.write === true || grant.manage === true) &&
            (grant.principal_type !== "actor" ||
              grant.principal_id !== actor.actor_id),
        )
    )
      throw new AppDataError("runtime_producer_grants_invalid");
    await this.client.guard();
    if (JSON.stringify(this.local()) !== JSON.stringify(local))
      throw new AppDataError("runtime_profile_changed");
    return { roster, connection, producer, actorId: String(actor.actor_id) };
  }
  async authorizeSource(source: {
    channelId: string;
    authorNpub: string;
    recipientNpub: string;
  }): Promise<void> {
    const { producer } = await this.binding();
    if (
      source.channelId !== producer.parent_resource_id ||
      source.recipientNpub !== this.client.binding.signerNpub
    )
      throw new AppDataError("runtime_source_channel_mismatch");
    if (!this.local()?.canInstruct(source.authorNpub))
      throw new AppDataError("runtime_instructor_denied");
  }
  async authorizeAuthor(authorNpub: string): Promise<void> {
    await this.target();
    if (!this.local()?.canInstruct(authorNpub))
      throw new AppDataError("runtime_instructor_denied");
  }
}
