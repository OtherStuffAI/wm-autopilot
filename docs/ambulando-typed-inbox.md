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
generation, assignment revision, agent actor and the preparation row version. The preparation `lease_expires_at` is the
capture's immutable `captured_at`, not the wall clock, so every rebuild of the batch is byte-identical. NStack keeps one
receipt per mutation id hashed over the whole request: identical bytes replay the committed batch, changed bytes answer
409 `mutation_id_reused`, and a stale row version is a distinct CAS conflict that rolls the batch back
(`tower/docs/contract/app-data-v5.md`, "Atomic batches"). `src/ambulando/inbox-channel-defaults.test.ts` runs the embedded
script, checks its ids and digest against `personal-inbox.ts`, and replays lost-response retries against an emulation of
those semantics. The emulation is not a live Tower run.

## Activation (operator)

* Add an `appDataBindings` entry for the Inbox agent profile, workspace and data app to its signing policy and reissue the
  agent's sessions (`docs/app-data-broker-binding.md`).
* Restart Autopilot so the `app_data` tool, the broker route and the removal of the typed intake take effect.
* An existing channel whose `context_prompt` is empty is repaired by the owner's Ambulando client with a conditional write: it reads the
  channel, sends the version as `expected_row_version`, and Tower applies the metadata merge and the write under that check (409
  `channel_version_conflict` when the channel changed, after which the client re-reads and never overwrites a saved prompt). This needs a
  Tower that advertises `concurrency.conditional_patch = "expected_row_version"` on channel GET/PATCH (NStack `28a0a09`/`b3cf4d0`,
  not live until that Tower is deployed). Against an older Tower the client skips the repair rather than writing unconditionally.
  On channel `a075452d` only the owner actor holds `channel.manage`; the agent has no delegation.

## Core-app (non-typed) Personal Inbox

`src/ambulando/personal-inbox.ts` still carries a bundled prompt and structured-output publisher for the fresh app
consumer (`AmbulandoRuntime`, wired through `AmbulandoSessionDispatch`). It serves core-installed workspaces, not typed
ones, and is retained. Read-only inventory (2026-12-08): the live consumer store holds no enrollments, so it currently serves no workspace here.
The compatible migration plan is a separate piece of work (core-variant defaults and `app_data` core namespace first, removal last).
