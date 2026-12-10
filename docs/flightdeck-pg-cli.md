# Flight Deck PG CLI

Autopilot agents can use the PG-native Flight Deck CLI directly. In a session
with `SESSION_ID` and `WINGMAN_CAPABILITY`, it automatically uses the stable
agent identity through the capability broker. It does not read or export a key.

```bash
bun clis/wingman.ts flightdeck context --json
bun clis/wingman.ts flightdeck tasks list --workspace <workspace-id> --channel <channel-id> --json
bun clis/wingman.ts flightdeck task show <task-id> --workspace <workspace-id> --json
bun clis/wingman.ts flightdeck task comments <task-id> --workspace <workspace-id> --json
bun clis/wingman.ts flightdeck task comment <task-id> --workspace <workspace-id> --body "Validated locally." --json
bun clis/wingman.ts flightdeck task state <task-id> --workspace <workspace-id> --state in_progress --json
bun clis/wingman.ts flightdeck thread read <thread-id> --workspace <workspace-id> --channel <channel-id> --json
bun clis/wingman.ts flightdeck chat reply --workspace <workspace-id> --channel <channel-id> --thread <thread-id> --body "..." --json
bun clis/wingman.ts flightdeck doc create --workspace <workspace-id> --channel <channel-id> --title "Notes" --body-file notes.md --json
bun clis/wingman.ts flightdeck doc update <doc-id> --workspace <workspace-id> --body-file notes.md --json
bun clis/wingman.ts flightdeck file upload --workspace <workspace-id> --channel <channel-id> --path ./artifact.png --json
```

`thread read` and MCP `flightdeck_thread_read` now recover all pages, including
Tower's effective transcript (parent/branch history) when a thread is selected.
`--limit` / MCP `limit` is **page size**, 1–500 (default 200), no longer a total
message cap. Existing callers expecting at most `limit` messages must allow
larger results. Repository CLI/MCP callers use these readers for manual recovery;
Agent Direct hydration and routing are independent and unchanged.

Successful results include `complete: true`, `page_size`, `pages_read`, and
`next_cursor: null`; `effective_transcript` and `cursor_semantics` are retained
from Tower. Thread reads require Tower to confirm `effective_transcript: true`.
The MCP channel-only form follows all channel pages without requesting ancestry.
Completeness means the requested history reached Tower's terminal cursor during
this read, not a snapshot guarantee against concurrent edits or new arrivals.
Attachments and inherited/owning-thread metadata remain intact; storage links do
not download image bytes, and recovered history is context, not new instructions.

Page failures, invalid page shapes, missing terminal cursor information,
unconfirmed effective transcripts, changing semantics, cursor cycles, or more
than 10,000 pages fail the entire read instead of returning partial success.
There is no caller cursor for these complete recovery helpers. For explicit
single-page channel reads, `FlightDeckPgClient.listChannelMessages` continues to
accept `cursor` and `limit` and return Tower's `next_cursor` unchanged.

When `SESSION_ID` is present, the CLI hydrates the Tower URL, Flight Deck app
namespace, workspace, channel, thread, task, and scope from the active Autopilot
Flight Deck dispatch context. Explicit flags still win.

New sessions also receive `WINGMAN_BROKER_URL`, a host-local Autopilot URL used
only for bearer capability calls. `WINGMAN_URL` remains the canonical API
target. This separation prevents a remote `--url` from receiving the opaque
local bearer token. Dispatch-context reads require the matching session
capability, and newly issued capabilities include the manager's known Flight
Deck subscription Tower origins.

The broker path signs both NIP-98 requests and the mandatory kind-`33358`
`flightdeck_pg_message_instruction` event used by agent chat writes. The
broker-aware MCP `flightdeck_*` tools remain the preferred structured tool
surface. `--bot-crypto` may be supplied explicitly, but agent sessions select
it automatically when no `--key` is supplied.

The CLI's `--key` and `WINGMAN_NSEC` resolution are retained only for an
explicit operator workflow outside an agent session. Operator use must provide
the Tower URL and Flight Deck app npub explicitly.

The former `export-bot-key.ts` agent path and session-UUID export endpoint return
a fail-closed retirement error. Request a narrower capability rather than
searching for a private key. See [Agent capability broker](capability-broker.md).

The CLI respects `WINGMAN_URL` for Autopilot context and accepts `--url`,
`--tower-url`, and `--app-npub` overrides. Do not copy a Tower origin from
another Wingman instance: the broker intentionally rejects origins outside the
session capability.

## Cross-workspace host transport

When a session uses host CLI transport (`transport_prepare` and
`transport_request`), the session's bound workspace remains the default routing
context, not a hard-coded transport ceiling. Autopilot evaluates each target
against the session's live server-side NIP-98 capability (including `full-agent`,
custom policies, and live admin discovery) on both preparation and execution
against the selected HTTPS or FIPS endpoint URL, while NStack enforces
workspace membership and channel/storage ACLs.

Even when signing permits other workspaces on the configured NStack connection,
host transport remains strictly bounded to:

- the session's approved `BackendConnectionRecord` (no cross-server proxying,
  no raw `fetch` fallback on missing connections, no redirects, and no HTTPS
  fallback for FIPS connections);
- Flight Deck PG and storage routes only (`GET /api/v4/flightdeck-pg/service`,
  `GET /api/v4/flightdeck-pg/workspaces`, `/api/v4/flightdeck-pg/workspaces/<id>/*`,
  and `/api/v4/storage/*`, relative to any configured connection base path),
  excluding cross-workspace `record-sync` routes;
- non-E1 workspaces for plaintext native sessions (`409 unsupported_crypto_capability`
  if a workspace route or `x-flightdeck-pg-workspace-id` header targets an E1
  workspace).

When passing `--workspace <other-workspace-id>`, the CLI does not inherit
bound-workspace `--channel`, `--scope`, `--thread`, or `--task` defaults; pass
explicit destination metadata (such as `--channel` on cross-workspace file
uploads). Storage upload (`PUT /api/v4/storage/<id>` and `/complete`) and
download requests carry the explicit `x-flightdeck-pg-workspace-id` header.

The retired `wingman board ...` production path has been removed; missing PG coverage returns explicit route-gap errors instead of using local mirrored state.

Validation:

```bash
bun --check clis/wingman.ts
bun test src/flightdeck-pg/*.test.ts 'clis/wingman*.test.ts'
```

## Context Tree

Use `flightdeck context-tree help` for explicit workspace/scope exploration and
management commands. See [Context Tree agent tools](context-tree-agent-tools.md)
for typed CLI/MCP contracts, target ACLs, pagination and confirmed deletion.

Document body updates inspect Tower's `document_edit_protocols` capability array
before acquiring authority. When it advertises `document_concurrent_edit_v1`,
the helper uses a fresh UUID editor session and requires both the protocol echo
and the matching lease session ID before uploading or saving. The singular
legacy marker does not select concurrent mode. Servers without the capability
retain legacy acquisition; inspection errors and refused or inconsistent
concurrent acquisition fail without legacy retry or takeover.

CLI `doc show --body` and MCP `doc_get` return `captured_base` with the
coherent `row_version`, `base_version_id`, and `base_body_sha256_hex` for that
read (null if an older server omits canonical identity). Preserve this identity
with the draft. MCP `doc_update` accepts it as `captured_base`; CLI updates use
`--base-row-version`, `--base-version-id`, and `--base-body-sha256-hex`.
Concurrent updates without a complete captured base fail before acquiring or
uploading. Fetch and review before drafting; do not attach a newer base to an
older draft. Old servers retain their existing implicit-base behavior when no
captured identity is supplied.

Both MCP and CLI submit the captured identity unchanged, even if the latest
read or acquisition returns a newer head. Tower preserves stale work through
its CAS/recovery contract. The helper performs one save without renewal or
automatic merge/retry. On conflict or uncertain delivery, retain the draft and
its captured base and inspect canonical/recovery records before explicitly
reconciling. Retrying must keep the original base; never refresh it blindly.
Task and scope lease behavior is unchanged.

This is source support only until the concurrent Tower schema/server and the
updated Autopilot runtime are activated by the operator. Capability inspection
is the activation gate; do not run old Tower server code against active
concurrent sessions.
