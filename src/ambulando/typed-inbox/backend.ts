import { AppDataError } from "../../app-data/client";
import {
  fetchFlightDeckPgChannel,
  fetchFlightDeckPgChannelGrants,
  fetchFlightDeckPgChannelMessages,
  fetchFlightDeckPgScopeChannels,
  fetchFlightDeckPgWorkspaceScopes,
  type FlightDeckPgBotIdentity,
  type FlightDeckPgMessage,
} from "../../agent-chat/tower-client";
import type { VerifiedMessageSource } from "../message-source";
import type { TypedInboxBackend } from "./producer";
import { typedMessageSource } from "./source";
import { typedInboxChannel } from "./contract";
import type { TypedInboxSourceRef } from "./intake";

export interface TypedInboxTowerFunctions {
  fetchChannel: typeof fetchFlightDeckPgChannel;
  fetchGrants: typeof fetchFlightDeckPgChannelGrants;
  fetchMessages: typeof fetchFlightDeckPgChannelMessages;
  fetchScopes: typeof fetchFlightDeckPgWorkspaceScopes;
  fetchScopeChannels: typeof fetchFlightDeckPgScopeChannels;
}

export const defaultTowerFunctions: TypedInboxTowerFunctions = {
  fetchChannel: fetchFlightDeckPgChannel,
  fetchGrants: fetchFlightDeckPgChannelGrants,
  fetchMessages: fetchFlightDeckPgChannelMessages,
  fetchScopes: fetchFlightDeckPgWorkspaceScopes,
  fetchScopeChannels: fetchFlightDeckPgScopeChannels,
};

export interface TypedInboxTowerContext {
  backendConnectionId: string | null;
  subscriptionId: string;
  backendBaseUrl: string;
  workspaceId: string;
  appNpub: string;
  botIdentity: FlightDeckPgBotIdentity;
}

const MAX_SOURCE_PAGES = 10;
const MAX_SCOPES = 100;

/** Flight Deck PG reads for the typed Inbox (channel metadata, grant bundles, owner capture messages). */
export function createTypedInboxBackend(
  context: TypedInboxTowerContext,
  tower: TypedInboxTowerFunctions = defaultTowerFunctions,
): TypedInboxBackend & {
  /** Inbox channels the agent can see (a scope is visible through any channel the agent may read). */
  inboxChannels(): Promise<Array<{ channelId: string; ownerNpub: string }>>;
  source(
    ref: TypedInboxSourceRef,
    agentNpub: string,
    requireMention: boolean,
  ): Promise<VerifiedMessageSource>;
} {
  const base = {
    backendConnectionId: context.backendConnectionId,
    subscriptionId: context.subscriptionId,
    backendBaseUrl: context.backendBaseUrl,
    workspaceId: context.workspaceId,
    appNpub: context.appNpub,
    botIdentity: context.botIdentity,
  };
  return {
    async inboxChannels() {
      const found: Array<{ channelId: string; ownerNpub: string }> = [];
      const scopes = await tower.fetchScopes({ ...base, limit: MAX_SCOPES });
      for (const scope of scopes.scopes.slice(0, MAX_SCOPES)) {
        const scopeId = (scope as { id?: unknown }).id;
        if (typeof scopeId !== "string") continue;
        const channels = await tower.fetchScopeChannels({ ...base, scopeId, limit: 200 });
        for (const channel of channels.channels) {
          const inbox = typedInboxChannel(channel);
          if (inbox) found.push(inbox);
        }
      }
      return found;
    },
    async channel(channelId) {
      return (await tower.fetchChannel({ ...base, channelId })) as unknown as Record<string, unknown>;
    },
    grants(channelId) {
      return tower.fetchGrants({ ...base, channelId });
    },
    async source(ref, agentNpub, requireMention) {
      let cursor: string | null = null;
      let found: FlightDeckPgMessage | null = null;
      for (let page = 0; page < MAX_SOURCE_PAGES && !found; page++) {
        const result = await tower.fetchMessages({
          ...base,
          channelId: ref.channelId,
          threadId: ref.threadId,
          cursor,
          limit: 200,
        });
        found = result.messages.find((m) => m.id === ref.messageId) ?? null;
        cursor = result.next_cursor ?? null;
        if (!cursor) break;
      }
      if (!found) throw new AppDataError("message_source_invalid", 404);
      const source = typedMessageSource({
        message: found,
        workspaceId: context.workspaceId,
        channelId: ref.channelId,
        agentNpub,
        requireMention,
      });
      if (source.threadId !== ref.threadId) throw new AppDataError("message_source_invalid");
      return source;
    },
  };
}
