# Encrypted workspaces (E1) in Autopilot — isolated pilot

Status: isolated pilot only. No production activation, workspace conversion, files/media, cloud or
encrypted schedules. NStack owns shared records, state, storage and ACLs; Autopilot owns execution
and key custody. The vendored E1 core (`src/crypto/workspace-e1*.ts`) is byte-identical to Tower
`d9e743f` (see `src/crypto/vendor-provenance.json`).

## Flow

1. **Expectation.** `data/workspace-e1.db` holds a sticky per-workspace expectation with two parts:
   - **Verified pins:** policy generation and event id. These come only from the local keyring after
     it verifies signed events (control-plane install or policy, holder-lineage roll, boot restore).
     They are the restore floor and never decrease.
   - **Observations:** the mode and generation NStack reports. They can mark a workspace encrypted or
     paused, but never become pins.

   A `standard` report, a rollback below the pin, equivocation, lock, restart, missing keys or an
   unknown state all refuse execution; none of them falls back to plaintext handling.

   **Policy catch-up:** when NStack's head is ahead of custody, the poll walks the ordered signed
   `policies` chain one generation at a time, even while paused. Custody verifies each step against
   its own pinned head. Same-epoch steps (fence, pause) apply as policy updates; a new epoch takes
   the bot's roll grant against exactly that step. A gap, a forged step or an equivocating chain
   stops the walk.
2. **Legacy gate.** The subscription's existing poll, inbox or stream owner asks the E1 runtime first,
   and gets one of three answers:
   - **Drop:** the workspace is encrypted, so legacy events are ignored.
   - **Deliver:** the workspace is positively standard, meaning NStack's `/service` capability list is
     published and lacks `workspace_e1_v1`.
   - **Hold:** the status is unknown. No legacy fetch, no hydration and no cursor acknowledgement
     happen, and probing retries with bounded backoff (2 s, doubling, up to 60 s).

   While a FIPS event stream is healthy, E1 is polled on the same cadence inside that owner. In the
   strict agent inbox (every new Connect subscription), the E1 decision comes first: encrypted and
   unknown workspaces never touch the legacy notification-only ceiling or inbox routes, which Tower
   refuses for encrypted workspaces. Only a positively standard workspace verifies its ceiling and
   polls the inbox.
3. **Dispatch.** Admitted min-refs are paged from `GET /encryption/instructions` using the opaque
   `cursor`/`next_cursor`. Each poll handles at most 10 pages of 100 and 1 execution.
   - The in-memory continuation moves past a page only once every item on it is settled or
     attempted, so a budget stop never skips an item.
   - The continuation resets after a full sweep, a non-advancing cursor, a page error or a
     reconnect.
   - Instructions past the signed `I.expires_seconds` (plus 60 s skew) are settled as `expired`
     without being hydrated.
   - Terminal outcomes are recorded once: expired, authority lost, invalid, unsupported, uncertain,
     failed.
   - Generic failures retry at most 3 times. A prepared but unreceipted reply becomes `uncertain`
     and is never resent blindly.
4. **Verification.** Custody applies the pilot gates (pilot family, `explicit_mention`), then calls
   the shared keyring seam `verifyInstructionForExecution`. The seam resolves the held key internally
   and runs the shared SDK checklist under custody fences. Authority is rechecked before inference
   and before the reply.
5. **Execution.** Only an ephemeral restricted Pi executor runs E1 work:
   - It uses the real pi-acp with `src/agents/pi-e1/restricted-pi-launcher.ts`.
   - It is not a ProcessManager session, so no transcript reaches MessageStore, prompt queues,
     archives, journals or dashboards.
   - Its private agent directories live under the instance-owned `data/workspace-e1-executor` (0700),
     which is the only place swept at boot.
6. **Reply.** The dispatcher encrypts the final answer as the bot, in the originating location
   (top-level when unthreaded). It sends structural fields only, and emits no instruction (I) and no
   notifications from model-written mentions.

## Protected custody state

- **What is stored:** the keyring's native `exportProtectedState`/`importProtectedState` blobs. The
  keyring binds them to the bot pubkey and a per-install device id, and refuses rollback, forks and
  tampering. They are stored atomically (0600) under `data/workspace-e1-state/`.
- **Protector:** the SDK's AES-256-GCM under a 0600 instance key file in that directory. It is
  outside model reach, but readable by the same OS user (see the host gate).
- **When it is written:** after every verified install, policy application and roll. If persisting
  fails, custody is wiped.
- **Boot restore:** every persisted blob is restored, floored at the verified pin, before
  subscriptions start. A failure wipes that bot's custody (fail closed).

## Out-of-band invite acceptance

The token format is `wm-e1-invite` v1; see `docs/contract/e1-invite-token-v1.md`, vendored verbatim
from the Flight Deck web pilot with its test vector.

1. **Delivery.** The owner, or an owner-space `sessions:manage` delegate, posts
   `accept-invite {botNpub, inviteToken}`. The token never travels through chat, tasks, logs or
   models.
2. **Gates.** The restricted-executor host flag must be ON and no native session may be active.
   The token's origin must equal the origin of the owner's single existing subscription for that bot
   and workspace. All requests use that subscription's transport; the token URL is never fetched.
3. **Preconditions.** The workspace is marked expected-encrypted first. The bot must already be a
   workspace member, admitted by the owner UI; otherwise the call returns `bot_not_workspace_member`.
4. **Anchor check.** The invite anchor is verified in custody. It must be `known_recipient` for this
   bot, and the token pins must equal the signed anchor.
5. **Recipient proof.** The proof is signed in custody and the invite secret is wiped. The
   non-secret pin and the exact signed proof are persisted before posting; if persisting fails,
   nothing is posted.
6. **Recovery.** A lost acknowledgement or a restart leaves the row `rp_pending`, and the
   subscription poll reposts the identical proof (NStack replays it). A definitive refusal is
   terminal. Rows are bound to the accepting owner: only that owner's subscription for the bot
   recovers them, and the grant install additionally needs the restricted-host gate.
7. **Grant.** Once the holder issues the grant, the poll fetches the bot's own grant and installs it
   with `invite` trust from the stored pin only, against the policy the signed anchor names (IA[8]),
   never the latest head. It then catches up along the policy chain. Delegates cannot pass free-form
   trust or sign raw proofs.

## Restricted Pi executor

- **Pi binary:** pinned to `@earendil-works/pi-coding-agent@0.83.0`, the real `dist/cli.js`,
  resolved and verified on every launch.
- **Arguments:** only pi-acp's exact shape is accepted.
- **Flags Pi always gets:** `--no-session --no-builtin-tools --no-extensions --no-skills
  --no-prompt-templates --no-context-files --no-approve --offline`, plus `-e` for the reviewed
  extension and `--tools` listing exactly its tools.
- **Tools:** `flightdeck_thread_read` only, bound to the originating channel and thread.
  - The server's thread filter is untrusted: every returned row's signed `thread_uuid` must equal the
    bound thread (empty when top-level). Any other row fails the whole read before decryption.
  - Document and task reads are withheld until NStack offers a contract to check the instruction
    author's live read ACL. The bot must not read as a deputy for the author.
  - Only sessions held in the in-memory executor registry reach encrypted tools. Native sessions are
    refused before any decrypt or encrypt.
- **Model configuration** (harness names):

  | Variable | Meaning |
  |---|---|
  | `ENC_ISO_MODEL_BASE_URL` | OpenAI-compatible `/v1` endpoint |
  | `ENC_ISO_MODEL_ID` | Exact model id |
  | `ENC_ISO_MODEL_KEY_FILE` | Optional per-run inference key; written only to the private `models.json` |

  Optional overrides: `WINGMAN_E1_PI_CLI`, `WINGMAN_E1_NODE`.

## Tool audit evidence

After each typed tool call from a restricted executor, the server log records one opaque line:

`[workspace-e1-tool] {"sessionId":"e1-exec-…","execution_id":"…","instruction_uuid":"…","action":"thread_read","status":200,"record_count":N,"records_digest":"<sha256>"}`

`execution_id` and `instruction_uuid` are the opaque ids of the durable claim in
`workspace-e1.db`. `records_digest` is the lowercase-hex SHA-256 over the 64-character lowercase-hex
signed revision (M) event ids the call read: sorted lexicographically, joined with `\n`, no trailing
newline, UTF-8. A holder can recompute it from the NStack rows' `metadata.e1.m_event.id`. The line
carries no content, no content hash and no key material. Calls refused before reaching the tool
handler produce no line. A failed call is logged with its status, `record_count` 0 and a null digest.

## Identity, control plane and host gate

- **`/api/mcp/wingman/*`:** a presented session capability is the caller identity, and a
  mismatching `sessionId` is refused. Executor sessions are reachable only with their own capability
  and only on the typed Flight Deck route.
  - Unauthenticated localhost callers naming standard sessions keep their existing behaviour. That
    global refactor is out of scope; the host gate below covers E1.
- **Session capabilities** cannot reach `/api/mcp/capabilities/workspace-encryption/*`
  (`workspace_e1_control_plane_only`).
- **Control plane:** `POST /api/workspace-encryption/control/{sign-recipient-proof,install-grant,apply-policy,restore,lock}`
  with `botNpub` and `workspaceId`. The bot must be managed by the authenticated owner.
  - **Accepted as owner,** under existing auth with no new human-only gate: the owner's session
    cookie, or a NIP-98 signed with the owner's own key. The latter includes a user-approved Tier-2
    delegated grant, because that is signed with the owner's key and is therefore the owner's
    explicit delegation.
  - **Never accepted as owner:** bot/agent (Tier-1) signatures and session-capability signatures.
- **First-pilot host gate:**
  - Key install, apply-policy, restore and executor launch are refused while any native agent session
    is active on the host.
  - While the host holds E1 custody, ProcessManager refuses every native session (create, rebind,
    warm-restart rehydrate).
  - When a workspace is first marked encrypted, native sessions bound to it are stopped.
  - With the flag ON, the terminal/PTY (including its WebSocket), managed apps (including boot
    autostart) and pipelines are also disabled. The first harness inventory is therefore: restricted
    E1 executors only, with no PTY, apps, pipelines or native agents.
  - This qualifies only an isolated restricted-executor host, not a general multi-agent host.

## Residual gates

- **Same-UID host:** run E1 only on an isolated host where restricted executors are the only agent
  sessions.
- **Model writes:** the model's task/doc write tools and doc/task reads stay disabled until the
  author-ACL contract exists.
