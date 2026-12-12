# Changelog

## 2026-12-12 (build 69)

- Home keeps live session rows and mobile cards mounted while activity, names, models, timestamps and group counts change. Stopped and crashed sessions leave the list immediately on termination events.
- Active means the harness is running a turn. Idle means the harness is stable and waiting for input. Starting sessions are labelled separately.
- Reconnect and tab wake reconcile missed changes against the session list. A Reconnecting indicator remains visible while the stream or snapshot is unavailable. Routine events update Dexie without refreshing the full list.
- An operator restart and browser reload activate the new static asset version.

## 2026-12-10 — Cross-workspace Flight Deck transport aligned with effective signing authority

- Align host Flight Deck transport (`transport_prepare` and `transport_request` on `/api/mcp/wingman/flightdeck`) with the authenticated session capability's effective server-side NIP-98 signing policy via a read-only, non-nonce-consuming broker evaluator (`CapabilityBroker.authorizeTransportTarget`), reusing the exact policy logic from `/api/mcp/capabilities/nip98`.
- Allow explicit cross-workspace requests and workspace/service discovery (`GET /api/v4/flightdeck-pg/workspaces`, `GET /api/v4/flightdeck-pg/service`, `/api/v4/flightdeck-pg/workspaces/<workspaceId>/*`, `/api/v4/storage/*`) on the session's approved NStack connection whenever the effective capability permits them (including `full-agent`, custom policies, and live admin discovery), while NStack remains authoritative for membership and channel/storage ACLs.
- Keep transport strictly bounded even under `full-agent`: fail closed when no approved `BackendConnectionRecord` is bound (preventing raw `fetch` or redirect fallback), enforce Flight Deck PG and storage route namespaces relative to any configured base path, reject path traversal/ambiguous encodings and non-FlightDeck Tower paths, block E1 encrypted target workspaces (`409 unsupported_crypto_capability`) on both workspace routes and storage workspace headers, keep bounded and cross-workspace `record-sync` bound to the session workspace, and verify exact bot/URL/method/body-hash signatures plus active session capability binding when present.
- Thread HTTP method and destination workspace metadata through `RemoteTowerTransport.prepare` and storage upload/download requests, and stop CLI dispatch defaults from inheriting bound-workspace channel/scope/thread/task IDs when `--workspace` targets another workspace.
- Server source change: requires an operator-authorized Autopilot restart to activate on a running instance.

## 2026-12-08 — Inbox defaults retry safety

- The Inbox channel defaults builder uses the capture's immutable `captured_at` for the preparation lease, so a retry after a lost response is byte-identical and replays instead of answering `mutation_id_reused`. The mutation id now also includes the preparation row version.
- Tests replay lost-response, changed-bytes and stale-version cases against an emulation of the generic App Data batch contract.
- Fix a stale `task-direct-runtime` fixture that omitted the now-required `next_cursor`.

## 2026-12-08 — Ambulando CLI and operating bootstrap

- Add the Ambulando CLI entrypoint while preserving Wingman commands.
- Require the shared Ambulando/NStack operating skill in managed Agent Direct, fresh app dispatch and Personal Inbox bootstrap prompts.
- Expose channel navigation and authenticated source-message attachment downloads in CLI help.


## 2026-12-08

- Direct Chat turns now time out on silence rather than on a fixed 5 minutes. A turn fails only after 5 minutes (`DIRECT_CHAT_IDLE_TIMEOUT_MS`) with no new session activity: new transcript cards, growing commentary, and tool calls and results all reset the clock. A 60 minute hard ceiling (`DIRECT_CHAT_MAX_TURN_MS`) stops a runaway turn. A session that exits or crashes fails the accepted-turn wait immediately.
- The submission lease now covers readiness plus the full ceiling, so a long turn no longer lets its lease lapse or allows a duplicate turn. Idle, ceiling and lease come from one module (`direct-chat-wait-policy.ts`); the duplicate constants are gone.
- A turn that timed out (now classed `session_wait_timeout`) is revived by the delivery reconciler when its session later produces a final reply, and that reply is published as the reply, not as commentary. Turns superseded by a fresh human message, or followed by a newer turn in the same thread, are never revived. Revival is limited to timeouts within the last ceiling window.
- Server source change: needs an operator-authorized restart to take effect.

## 2026-12-07 (build 68)

- Stop pipeline function registry loads from creating a new module on every load. Previously each load imported every function file through a new random `.wingmen-hot-*` snapshot. Bun keeps every imported path, plus each sibling filename it re-reads, in a fixed-capacity table that is never freed. With a 384-file functions directory the table filled after about 57 loads, and the next first-time `require()` (for example, launching an agent type for the first time) aborted the server with "Bun has run out of memory".
- Function modules are now reused while their source and hot-runtime helper graph are unchanged. Unchanged loads only read and hash files: they do no transpile, snapshot write, import or bundle.
- A changed entry, or a change anywhere in a hot helper's exact bundler input graph, still loads fresh code. Snapshots stay beside their source, so `import.meta`, relative imports and package resolution are unchanged. Snapshots for a directory are written as a batch and removed after import. Concurrent loads are coalesced.
- Failed modules are cached until their source or helper graph changes, then retried with backoff of 30 seconds doubling to 30 minutes. Stale code is never used as a fallback.
- Runtime function hashes and existing run pins are unchanged.
- Plain relative helpers keep their existing shared, process-lifetime module semantics.
- Bun still keeps every distinct version it has loaded until restart, so growth is now proportional to edits rather than to loads.
- This does not change or clean up any stored pipeline data. Server source change: needs an operator-authorized restart to take effect.

## 2026-11-30 (build 67)

- Bound retained Codex transcript snapshots to 16 MiB / 32 entries with idle expiry, oversized-entry bypass and in-flight invalidation protection. Full transcript results and final replies remain available.
- Persist native SDK message/tool updates before live-card eviction (1 MiB / 128 cards per adapter), poll only the current durable turn, and preserve full session history during live sync. Use message identities rather than prior snapshot length to recognize replies across turns.
- Defer missing-session publication recovery until manager restoration finishes, then preserve unresolved accepted work as `needs_review` with archived/stored/missing evidence and no replay or completion claim. Reviewed records are excluded from automatic recovery.
- Log aggregate retention budgets, parse queue depths and process memory without payloads. Server source requires an operator-authorized restart; this change does not activate or clean up live state.

## 2026-11-27

- Stream Antigravity/ACP thinking and intermediate progress through activity webhooks. Growing thinking messages publish bounded, content-versioned snapshots without repeating unchanged polls, including after monitor recovery; tool coalescing and Codex activity remain unchanged.

## 2026-10-30

- Label Triggers timestamps with their display timezone. Next run, Last run and run-history times now show a zone abbreviation, and the list and history note which timezone they are shown in (this browser's), separate from each schedule's own timezone.
- Rework Triggers setup and management. Create and edit share one guided form (When / What / Who runs it / Active window) with plain-language trigger and action choices, per-field help, inline validation (including timezone and pipeline JSON), a live summary sentence, and focus management. The list now shows status, readable schedule with timezone, target, identity, next/last run, an accessible enable switch, search and status/type filters, inline confirmation for Run now and Delete, visible refresh errors with retry, and clearer empty, loading and run-history states.
- Trigger types, payloads, owner identity handling and run behaviour are unchanged, except that file-watcher triggers with an active window now save the chosen timezone instead of the server default. Editing never rewrites a saved schedule: midnight stays 00:00 and custom cron expressions are kept verbatim (shown as "Custom schedule") unless you pick a different repeat. Frontend-only; reload the browser to pick up the change, no Autopilot restart needed.

## 2026-10-28

- Document Full Agent's existing arbitrary dedicated NIP-98 signing and add composition coverage for durable mode selection, running-client replacement adoption, private connection independence, exact request binding and replay rejection. Generic kind 27235 signing remains reserved.
- Allow ordinary Admin sessions to sign exact read-only Tower service/workspace/scope discovery requests through connections currently available to their own identity. Resolve only the selected HTTPS/FIPS endpoint; recheck live roles and connection grants without widening custom policies, workspace mutations or external ACLs.
- Apply the live human/agent Admin role consistently to supported server administration, including owner WApps, sessions, pipelines, schedules, control-plane reads and settings. Keep signer identity and resource ownership separate from creator or custody, and retain scoped delegation for nonadmins.
- Expand ordinary admin session signing across supported Autopilot API families and self-signed event kinds without overriding narrow capabilities, crypto size/peer policies, external ACLs, wallet budgets or identity custody. Keep reserved authentication, Blossom and Flight Deck message protocols validated.
- Remove implicit custodian authorization from verified NIP-98 requests; nonadmin cross-owner work requires active scoped owner delegation.
- Verify NIP-98 once per API dispatch, bind bodies and bodyless methods correctly, reject invalid explicit proofs without cookie fallback, and give independent same-second requests distinct nonces while rejecting exact-token replay.

- Show active stable bot identities and profile names alongside humans in Settings Users, without requiring bot login. Use the existing durable admin role and labelled **Is Admin** controls; configured bootstrap and last-admin protections remain in place.
- Let explicitly appointed human or bot admins manage every instance app through ordinary and owner-prefixed app APIs, independent of app ownership, profile custody or session ownership. Signers and app ownership remain intact; linked humans do not confer admin authority.
- Apply admin promotion, demotion and bot deactivation to live app authorization and bounded broker signing. Preserve deliberately constrained signing policies, narrow delegations, exact-session queue restrictions and separate Tower permissions.

## 2026-10-25

- Add direct NStack HTTPS address entry to Workspaces alongside saved NBrowser selection. Discover workspaces accessible to enabled local agents using existing signed Tower discovery; select, review, connect and retry through the same verified, duplicate-safe setup and monitoring. Invalid addresses, access failures and discovery errors remain visible.
- Add a disabled “Browse NStack directory — coming soon” choice explaining future Nostr announcements of FIPS and HTTP endpoints. Existing manual and AgentConnect setup remain available.

## 2026-10-22

- Add **Connect to NStack** in Workspaces: use Nostr Browser’s consented saved connections, select multiple workspaces, review setup, and see individual results with retry for failures. Existing AgentConnect and manual paths remain available.
- Verify Tower workspace descriptors with local agent identities before using existing PG onboarding, event monitoring, dispatch authorization and recovery. Repeated setup reuses matching connections and subscriptions; paused, revoked and locally disconnected subscriptions remain under their existing controls. Ambulando and Flight Deck resolve through the same workspace/app identities.
- Keep discovery, selection and setup results in Dexie with Alpine live queries. Cancellation and identity/discovery changes invalidate pending UI responses; connection health is shown separately from agent activity. Browser discovery supplies public connection details and never grants runtime authority.

- Add **Export nsec** under each bot’s **Identity & advanced** section for authenticated human administrators. A warning identifies the selected bot and its public key; explicit confirmation is required before requesting its current stored private key.
- Reject anonymous users, non-admins, bot identities, NIP-98/capability-broker callers, and delegated sessions. Export uses existing administrator authorization and stored vault custody only; it never rotates, regenerates, or provisions a key. Missing, external, or inconsistent key custody fails explicitly.
- Export responses disable caching. The browser keeps the result transient, clears it on dismissal or page hiding, and ignores responses after cancellation or a change of selection. Keys are excluded from ordinary bot metadata and are never persisted to browser application storage.
- Validation uses disposable fixture identities, including identity matching, access denial, explicit confirmation, cancel, selection, cleanup, and JavaScript MIME handling. Source changes require an operator-controlled Autopilot restart before live activation; implementation does not restart the service.
