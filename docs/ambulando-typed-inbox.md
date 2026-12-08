# Ambulando typed Personal Inbox

A **typed** Tower workspace cannot host the core Personal Inbox resources, so its Inbox is a private typed channel plus typed
App Data tables (`org.ambulando.typed-inbox.v1`, manifest profile version 3). Autopilot has **no Inbox-specific execution**:
the Inbox is an ordinary channel whose saved channel defaults carry the app contract, and an owner mention is handled by
ordinary agent dispatch.

## Flow

1. The Ambulando client provisions the channel with the exact grants below and saves
   [`ambulando-inbox-channel-defaults.md`](ambulando-inbox-channel-defaults.md) verbatim as
   `metadata.agent_chat.context_prompt` (Tower allows at most 8000 characters).
2. The owner's signed root message mentions the assigned agent. Autopilot loads the channel defaults into
   `channel_context` and dispatches the agent exactly as for any channel.
3. The agent reads the capture, verifies the owner binding and capture rows, and writes `capture_proposals`,
   `proposal_options` and a `ready` `capture_preparations` row in **one** `/batch` through the generic `app_data` MCP tool.
4. The client verifies the card (author, assignment revision, source row version, `content_sha256`) before it renders.

## Contract

* Channel metadata `{system_key: "ambulando.inbox", personal_inbox: {schema_version: 1, owner_npub}}`.
* Grants, exactly two person bundles and no group: owner `{channel.read, channel.write, channel.manage,
  channel.grants.read, channel.grants.manage}`; assigned agent `{channel.read, comment.create, channel.grants.read}`.
* Tables `inbox_bindings, capture_items, capture_preparations, capture_proposals, proposal_options, capture_selections,
  capture_handoffs` under manifest version 3, sha256 `45e24eefaab6f24fc589305d70531112219c2b22a18248d0bbec7d05f65900ab`.
  The agent writes only the three producer tables; NStack enforces this per table and row.

## Generic App Data access for agents

`app_data` (`src/mcp/tools/app-data.ts`) is not Inbox-specific. It lists the session's approved bindings
(`GET /api/mcp/capabilities/app-data-bindings`, live workspace and current approval only) and calls only App Data table, row,
batch, sync and capability paths beneath an approved `workspace/app/origin`. The origin, workspace and app come from the
broker's binding list, never from the model, and the broker re-checks every signature (`docs/app-data-broker-binding.md`).
No arbitrary URL is signed and no approval, manifest or install route is reachable.

## Idempotency

Proposal, option and preparation ids and the batch's `client_mutation_id` derive from workspace, app, capture, processing
generation, assignment revision and agent actor, so a retry sends identical ids and bytes and cannot create a second card.
`src/ambulando/inbox-channel-defaults.test.ts` runs the script embedded in the defaults and checks its ids and digest
against the contract implementation in `personal-inbox.ts`.

## Activation (operator)

* Add an `appDataBindings` entry for the Inbox agent profile, workspace and data app to its signing policy and reissue the
  agent's sessions (`docs/app-data-broker-binding.md`).
* Restart Autopilot so the `app_data` tool, the broker route and the removal of the typed intake take effect.
* An existing channel whose `context_prompt` is empty is repaired by the Ambulando client (revision-checked, never over a
  non-empty prompt).
