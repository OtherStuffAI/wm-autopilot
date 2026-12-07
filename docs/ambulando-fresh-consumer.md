# Ambulando fresh application consumer

This source adds an explicitly selected `fresh_app` transport. It does not install
an application schema, convert an existing typed subscription, start a model
watcher, or publish a native application. The ordinary subscription store remains
the host catalogue. Fresh subscriptions have a channel-specific
`ambulando:fresh_app:v1:<channel UUID>` namespace and are excluded from legacy
startup verification. Backend, profile and signing-policy stores remain the
existing control plane.

## Owner approval and native enrollment

All URLs below are on the configured Autopilot installation, authenticated using
its existing exact-URL/raw-body NIP-98 authentication. Native callers retain their
original transport and service pin. There is no browser/raw-key fallback.

* `GET /api/owners/:ownerNpub/app-consumers/targets` returns the actual local
  installation identity/endpoint, managed backend connections and enabled profiles.
  A verified delegate receives only already registered configurations within its
  resource filters, with `preapprovedOnly: true`.
* `POST /api/owners/:ownerNpub/app-consumers/enrollment/plan` accepts
  `{configuration, workspaceOwnerNpub, transport?}`. It performs no mutation.
  It returns `{plan, planCanonicalJson, planSha256, changes}`. The public plan contains exact backend,
  profile, signer, workspace, app, channel and manifest bindings, expected backend
  fingerprint, policy revision, configuration revision and a ten-minute expiry.
  Hash the exact UTF-8 bytes of the decoded `planCanonicalJson` string and compare
  `planSha256`. Parse that string for every review field and preserve it durably;
  native clients need not reproduce JavaScript JSON escaping or numeric encoding.
* `POST /api/owners/:ownerNpub/app-consumers/enrollment/approve` accepts
  `{planCanonicalJson, planSha256, approve: true}` after an explicit native review action. This
  endpoint requires the actual original owner signer. An optional `plan` object
  must be semantically identical to the canonical string; conflicting wrappers
  are rejected. Instance administration,
  delegated owner labels and child capabilities do not substitute for this step.
  It creates/adopts an exact managed connection and a narrow app-data policy for
  that profile/workspace/app/origin, then registers the configuration using CAS.
  This signing authority covers the workspace/app namespace under the bot’s current
  NStack ACL. It does **not** cryptographically restrict every NIP-98 request to
  one channel. The consumer and signed app-event guards separately bind its
  channel; `changes.signing.scope` and `changes.consumer` disclose these distinct
  scopes.
  It neither approves an app schema nor grants access to a recipient's inbox.
* `GET /api/owners/:ownerNpub/app-consumers/:subscriptionId` returns
  `{configuration, revision, status}`. A missing configuration has revision `0`.
* `PUT` at that URL accepts
  `{configuration, workspaceOwnerNpub, expectedRevision, operationId}`. The operation
  ID is a fresh UUID retained with the exact intended mutation. The local SQLite
  transaction stores configuration revision and operation receipt together.
  Replaying an old enable after a newer disable returns current disabled state;
  it never reapplies the old mutation. A different operation with a stale revision
  returns `consumer_revision_conflict`. Reusing an operation for another payload
  returns `consumer_operation_conflict`.

The same routes have `/api/app-consumers/...` aliases for an authenticated owner's
own space. Delegated routine operations require existing `sessions:read` or
`sessions:manage` authority, current delegation, and conjunctive profile, workspace,
app and path filters. Unsupported scope dimensions fail closed. A delegate may
only enable/disable an unchanged, already approved configuration. New backend or
signing authority requires the explicit owner approval above.

A configuration has exactly these fields:

```json
{
  "subscriptionId": "UUID",
  "ownerNpub": "npub...",
  "profileId": "existing enabled local profile ID",
  "rosterId": "app workspace_agents row UUID",
  "binding": {
    "profile": "fresh_app",
    "connectionId": "host managed backend UUID",
    "channelId": "canonical app channel UUID",
    "origin": "https://exact-nstack-origin.example",
    "serviceNpub": "npub...",
    "signerNpub": "stable profile bot npub",
    "workspaceId": "UUID",
    "appNpub": "npub...",
    "manifestVersion": "decimal string",
    "manifestSha256": "64 lowercase hex characters"
  },
  "enabled": false,
  "pollIntervalMs": 30000,
  "callsPerMinute": 120
}
```

Polling is bounded to 15–300 seconds; signing to 1–600 calls/minute. Unknown fields
are rejected. An existing local profile must enable direct chat and
`chat_intercept`. Its actual `instructorNpubs` governs instruction authority,
independently of workspace roles and message signatures. A fresh Mac backend can
be proposed without already being present in host managed targets. The plan
assigns a deterministic host connection ID when its input ID is empty.

## Source, runtime and delivery evidence

The host creates a broker-only service principal with no process/model session.
Its opaque capability stays in a trusted closure, permits only bound app-data
operations and kind-33358 app protocols, and cannot authenticate as a human or
model API caller. Revocation is permanent for that closure. Each dispatched child
uses its own capability for tools; it never borrows the watcher token.

The consumer verifies original signed message, structured and visible recipient,
current creator/updater provenance, directory, thread/root/branch access and local
instruction policy. Sync cursors remain opaque. Cursor progress and source
admission commit together. Unknown submission is reconciled against the existing
durable dispatch record; no blind second execution occurs. Ordinary edits that
retain a recipient preserve admitted original intent through immutable history,
under current ACL. Newly added mentions may trigger; retained mentions do not.

Roster/connection records must be authored and last updated by the current owning
manager, in the canonical channel. A producer is a dedicated child resource,
inherits read only, and grants write/manage only to the stable bot. The consumer
compares records against the actual local installation/profile. A health response
or enabled row is not proof of running work.

Activity uses the agreed signed 18-element tuple, actual owned runtime witness and
short lease. Tool commentary uses signed 20-element tuples and immutable IH rows.
`agent_activities.commentary_head_seq` is a separate committed commentary head.
Each commentary insert atomically CAS-increments that head and appends exactly
its next sequence. UUID page order is not commit order: readers capture head H,
read and verify all actual IH sequences `(cursor,H]`, and advance only through
contiguous covered rows. Lifecycle `sequence` is never a history cursor. Current
producer revision is required for live authority; readable historical proof must
not disappear solely because producer write permission was later revoked.
Current viewer/source read revocation still redacts history.

Detached comment metadata is exactly
`authored_comment_v1: {version: 1, event: {id,pubkey,created_at,kind,tags,sig}}`.
Content is reconstructed from the row body. Proof binds the actual current editor,
source table/parent/container, row version and body hash; historical creator is
not borrowed as editor authority. Comment metadata is capped at 32768 bytes.

Recipient inbox creation and producer grants are explicit independent actions.
The producer persists content-free source IDs, an atomic head/item/change/receipt,
and only verified mention, assignment and comment-tag triggers. Recipient rules
are producer read-only. Device-clock backdating cannot precede server head
creation. Inbox commit proves persistence, not background or device delivery.

**Background FCM delivery is unavailable in this candidate.** Actual project,
sender, package, granted permission, leased token, recipient transport enrollment
and provider credential configuration are absent. No live credentials were read.
No transport is claimed from preferences or registration metadata. Adding that
provider/enrollment integration is a scoped follow-up, not a new NStack domain
API or table.

## Personal Inbox enrollment

`AmbulandoRuntimeAuthority.authorizeSource` accepts a capture only from the channel
that holds the roster's producer resource. Assigning a Chief of Staff in the app
grants it read/write on the owner's private Inbox channel and writes
`inbox_bindings`; it does not enroll a runtime. An agent enrolled on a DM or any
other channel is refused for Inbox captures (`runtime_source_channel_mismatch`).
Inbox preparation needs its own owner-approved enrollment on the Inbox channel:

| Step | App (owner) | Autopilot |
| --- | --- | --- |
| Assign CoS | Inbox channel grant (read/write), `inbox_bindings` with `runtime_kind: autopilot`, `provisioning_state: active` | none |
| Enroll on Inbox | channel grant to the agent, producer child resource (`inherit_permissions: ["read"]`, owner-owned, agent read/write/manage), `autopilot_connections`, `workspace_agents` (`binding_revision` > 0, runtime installation/service/endpoint/producer) | enrollment plan/approve with `binding.channelId` = Inbox channel, `rosterId`, the selected manifest profile |
| Capture | signed kind 33358 root message mentioning the agent, `message_mentions`, `capture_items` | consumer → `AmbulandoSessionDispatch` → claim (`preparing`) → structured proposal → `ready` |

Every preparation write stores `attempt_operation_id` as
`nameUuid("ambulando:inbox:attempt:" + operation)`, derived from the consumer intent
key at claim, publish and failure. Intent keys exceed the column's 128 characters.

### Owner-assignment intake

Captures saved while the Inbox was unassigned, or for an earlier agent, carry no
mention of the current agent. Recovery admits them only through the enrolled
Inbox subscription (`binding.channelId`), never by scanning other channels, when
all of these hold under current reads:

* the single live `inbox_bindings` row's `owner_actor_id`, server-stamped
  `created_by_actor_id` and `updated_by_actor_id` all equal the Inbox channel
  resource's `owner_actor_id`; `owner_npub` matches that actor; it is `active`,
  has `runtime_kind: "autopilot"`, and assigns this agent (actor and npub);
* the capture is created by that owner, `active`, and has no selection or handoff;
* its root message and thread are owner-created, unedited since capture
  (`row_version` equals `source_row_version`), and carry the original valid
  kind 33358 signature and tags; nothing is re-signed or rewritten;
* the source then passes `authorizeSource` (producer channel and instructor).

The source is marked `intake: "inbox_assignment"` and re-verified the same way
before dispatch and publication. Every Inbox recovery admission, whether admitted
by assignment or by a current mention, uses an intent key bound to capture,
generation, assignment revision and assigned agent actor, so reassignment back to
an earlier agent or a same-agent revision bump admits again. Inbox routing requires
`runtime_kind: "autopilot"`; a binding with no runtime or `cloud` is never handled
here. Missing preparations are matched against the
current assignment only, so a reassignment prepares earlier Ready or pending
captures again; an earlier agent loses channel access, its admissions are revoked,
and publication still checks the live assignment. Captures that mention the
current agent keep the mention path. Ordinary chat is unchanged.

`src/ambulando/inbox-enrollment-integration.test.ts` checks this against the real
core with disposable actors. The first test shows a DM enrollment cannot authorize
an Inbox capture, while an exact Inbox-channel enrollment prepares it to saved
Ready and replay adds nothing. The second, through `AmbulandoRuntime`, takes an
unassigned capture to Ready after assignment, fences the first agent on
reassignment, prepares the earlier Ready and pending captures for the new agent,
does so again on return to the first agent (on its original local store) and after
a same-agent revision bump, preserves the captures and earlier preparations, and
leaves processed work alone.
Only the model session and its witness are simulated.
`src/ambulando/inbox-assignment-source.test.ts` covers each refusal.

## Supported tools and limits

Fresh CLI/MCP supports current thread messages, signed replies, task
read/list/create/state/assignment/unassignment/comments, plain-text Doc
read/create/update with private objects, exclusive edit fence and stale recovery,
Doc comments/replies, private File/version reads, and canonical Goal v1 File reads
(`application/vnd.ambulando.goal+json`, `metadata.goal.schema_version = 1`). File
publication and Goal version preservation are exercised through the internal
private-provider adapter. Existing typed/relational Goals remain unchanged.

Unsupported commands fail explicitly without probing legacy routes. Current gaps
are inherited branch transcript rendering, attachment body hydration, agent
execution from comment tags, exposed CLI File/Goal mutation commands, dynamic
Napplet execution, feed ingestion and background push. These are not represented
as successful execution or delivery.

## Validation and activation

Run the public-source release type check with:

```sh
bun node_modules/typescript/bin/tsc --project tsconfig.release.json
```

Use `scripts/test-isolated-agent-runtime.ts` for tests importing existing runtime
stores. It copies source/CLI into a disposable tree and sets data/config/HOME roots
before imports. Never run those tests against the active host's singleton data.
Actual core/provider acceptance requires the task-owned fixture source copy and
the Android owner's exact schema file, through `AMBULANDO_CORE_FIXTURE_SCRIPT`,
`AMBULANDO_CORE_SCHEMA_PATH`, and optionally `AMBULANDO_CORE_TEST_OBJECTS=1`.
The dedicated fixture uses an exclusive task lock; run core acceptance sequentially.
Tests label the simulated process/model boundary; signed core, PostgreSQL, private
object provider, broker, dispatch store and prompt queue are real.

Source review and an operator-managed restart are required before activation.
Do not restart a shared Autopilot process from a managed session. A source commit,
passing fixture or saved configuration is not permission to activate, publish or
mark the parent application delivery complete.
