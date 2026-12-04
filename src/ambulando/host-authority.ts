import type { AppConsumerHostDependencies } from "./host";
import type { AppConsumerConfiguration } from "./host-store";
import { freshSubscriptionNamespace } from "./host-store";

export function authorizeConsumerConfiguration(
  deps: Pick<
    AppConsumerHostDependencies,
    "profile" | "connection" | "subscriptions" | "installation"
  >,
  value: AppConsumerConfiguration,
): boolean {
  const profile = deps.profile(value.profileId),
    connection = deps.connection(value.ownerNpub, value.binding.connectionId),
    subscription = deps.subscriptions.getBySubscriptionId(value.subscriptionId);
  return Boolean(
    profile?.enabled &&
      !profile.archived &&
      profile.managedByNpub === value.ownerNpub &&
      profile.botNpub === value.binding.signerNpub &&
      profile.directChat?.enabled &&
      profile.capabilities.includes("chat_intercept") &&
      connection?.serviceNpub === value.binding.serviceNpub &&
      connection.backendBaseUrl === value.binding.origin &&
      subscription?.sourceAppSchemaNamespace ===
        freshSubscriptionNamespace(value.binding.channelId!) &&
      subscription.lifecycleStatus === "active" &&
      subscription.managedByNpub === value.ownerNpub &&
      subscription.agentProfileId === value.profileId &&
      subscription.workspaceId === value.binding.workspaceId &&
      subscription.sourceAppNpub === value.binding.appNpub &&
      subscription.botNpub === value.binding.signerNpub &&
      subscription.backendConnectionId === value.binding.connectionId &&
      deps.installation(),
  );
}
