# Ambulando typed Personal Inbox intake

The core Personal Inbox (`src/ambulando/personal-inbox.ts`) runs where the Ambulando app owns core resources. A
**typed** Tower workspace cannot host those resources, so its Inbox is a private typed channel plus typed App Data tables
(`org.ambulando.typed-inbox.v1`, manifest profile version 3). This document describes the Autopilot producer for that
shape. The core path, its consumer and ordinary typed chat are unchanged.

## Contract (pinned in `typed-inbox/contract.ts`)

* Channel: typed `kind=channel`, metadata `{system_key: "ambulando.inbox", personal_inbox: {schema_version: 1, owner_npub}}`.
* Grants, exactly two person bundles and no group: the owner `{channel.read, channel.write, channel.manage,
  channel.grants.read, channel.grants.manage}` and the assigned agent `{channel.read, comment.create,
  channel.grants.read}`. Tower authorizes `GET …/channels/{c}/grants` with `channel.grants.read`, so the agent needs
  that read-only ACL permission to verify the channel's privacy. The bundle is pinned, never configurable; the earlier
  two-permission bundle fails closed as unverifiable until the owner upgrades it.
* Tables: `inbox_bindings, capture_items, capture_preparations, capture_proposals, proposal_options, capture_selections,
  capture_handoffs`, read and written under `x-nstack-app-data-manifest-version: 3` and sha256
  `45e24eef…900ab`. The agent writes only `capture_preparations`, `capture_proposals` and `proposal_options`
  (`comment.create`). It never writes a human table and never posts a message in the channel.
* A capture is the owner's ordinary signed (kind 33358) root message mentioning the agent, plus an owner-written
  `capture_items` row whose `source_message_id` and `source_thread_id` name it.

## Flow

1. The subscription runtime hydrates a typed chat mention. If the channel metadata is an Inbox channel owned by the
   message author and exactly one local agent is mentioned, `TypedInboxService.offer` runs **instead of** the ordinary
   chat reply (the agent could not reply there). Any other channel, author or mention is untouched.
2. `TypedInboxProducer.authority` reads the channel and its grants as the agent and requires the exact bundles above.
   Anything else, including an unreadable grant list (HTTP 401/403), refuses and writes nothing.
3. `TypedInboxData.availability` reads `/capabilities`. Only `not_installed` and the explicit unapproved-profile answers
   are a no-op; 401/403/503, a neutral `unavailable` and a version 3 profile with the wrong digest are errors.
4. The producer binds the capture to the owner's server-stamped `inbox_bindings` row (`assigned_cos_npub` is this
   agent, `runtime_kind` `autopilot`, provisioning `active`, matching actor ids and `assignment_revision`).
5. A durable admission (`ambulando_admissions`, the consumer store) drives claim → supervised preparation session →
   validated publication. Claim and publish are atomic `/batch` writes whose exact bytes and mutation id are retained
   (`ambulando_write_intents`) so a lost reply or restart replays the same mutation.
6. Before **every** send, replays included, the producer re-reads grants, binding and capture and refuses if the assignment
   revision, agent, capture generation or source row version changed. A fenced admission is revoked and writes nothing.
7. `TypedInboxService.tick` (30 s, plus at start) recovers active captures with no ready preparation, re-verifying each
   owner-signed source, and drains admissions. Each served channel is offered to every enabled local agent; only the
   agent the live grants and binding assign can act, so a newly assigned agent runs from its own claim.

## Operational notes

* The agent's signing identity is the subscription runtime's stable bot identity (stored or brokered). When the broker
  is used for typed App Data, the signing policy needs an `appDataBindings` entry for this workspace and app
  (`docs/app-data-broker-binding.md`).
* A 401/403 on the grants read (an agent still holding the old two-permission bundle) is `typed_inbox_grants_unverifiable`:
  nothing is written and the Inbox is never treated as absent.
* Typed tables expose no `container_id` filter. Queries use declared indexes only (`owner_actor_id` for the binding,
  `source_message_id` for the capture, `capture_item_id` + `processing_generation` for preparations, `proposal_id` for
  options); active captures are listed with an unfiltered, id-ordered read narrowed client-side, so the recovery scan runs
  at start and then every five minutes while draining runs every 30 seconds.
* Recovery works from `ambulando_typed_inbox_targets`. They are filled by an owner mention Autopilot serves (saved as soon as the
  channel is verified, even if the capture row is written a moment later) and by `TypedInboxService.discover`, which every
  five minutes lists the scopes and channels each candidate agent can see (a scope is visible through any readable channel),
  keeps only Inbox channels owned by the subscription manager whose exact grants assign that agent, and saves them. A capture
  sent before the agent was assigned, or while Autopilot was away, has no mention to serve, so discovery is what finds it;
  it is then admitted through the owner-assignment intake without rewriting the owner's signed source and without any chat message.
  A newly assigned agent re-prepares every still-active capture under its own claim; the previous agent's ready proposals
  belong to the previous assignment.
* Real-engine evidence lives outside the repo (disposable PostgreSQL plus Tower source); the repository tests use a
  synthetic typed server that enforces the same index, column, unique, CAS and idempotency rules.
