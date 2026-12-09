# App Data broker binding

Standard agent sessions receive v5 App Data authority only through an explicit
administrator-approved signing policy. A data app is independent of the app
routing Flight Deck chat. Session-create metadata, reporting hints and WApp input
cannot install this approval. NStack still enforces registration, actor permissions,
billing and row access on every request; a broker approval does not grant those.

Use the existing administrator API `POST /api/admin/signing-policies` to create a
policy with this shape (replace the placeholders with verified values):

```json
{
  "id": "approved-data-app",
  "name": "Approved data app",
  "description": "Explicit data namespace for the assigned agent profile",
  "enabled": true,
  "operations": ["nip98.sign"],
  "eventKinds": [27235],
  "nostrKindRules": [],
  "nip98Targets": [],
  "assignments": {
    "profileIds": ["<managed-agent-profile-id>"],
    "workspaceIds": ["<canonical-workspace-uuid>"]
  },
  "appDataBindings": [{
    "workspaceId": "<canonical-workspace-uuid>",
    "appNpub": "<canonical-data-app-npub>",
    "origin": "<verified-nstack-origin>"
  }]
}
```

Both profile and workspace assignments are mandatory. The actual session issuer
resolves the stable bot/profile before applying the policy. Each binding must
match the session workspace and an origin in its configured Tower workspace
baseline. A foreign or unavailable backend fails issuance; no routing-app fallback
exists. The administrator must verify the intended app registration before approval.
This version does not query NStack registration while issuing a capability.

The resulting target permits GET, POST, PUT, PATCH and DELETE only beneath
`/api/v5/workspaces/<uuid>/apps/<app-npub>`, with a segment boundary. Every mutation,
including DELETE, requires a SHA-256 hash of the exact transmitted body. The signed
NIP-98 event binds the complete URL including query, method, payload and stable bot.
The broker refuses ambiguous encoded, repeated-separator and traversal paths before
URL normalization. Clients must use canonical paths and hash the same bytes they send.
NStack must independently check payload hashes for DELETE JSON bodies.

After installing a policy, explicitly reissue the intended active session through
`POST /api/admin/signing-policies/sessions/<session-id>/reissue`. New sessions use
current approvals automatically. No session metadata change is needed for the data
app. The existing policy editor's generic target controls do not expose these
bindings; use the API and preserve `appDataBindings` when editing its policy.

App Data approvals are rechecked at every signing call. Removing a binding,
disabling or deleting its policy immediately prevents new signatures with an
already-issued bearer unless another active policy explicitly approves the same
binding and profile. Changing the session workspace also denies signing. This is
specific to App Data approvals; legacy custom NIP-98 targets retain their existing
snapshot/reissue semantics. Previously issued NIP-98 events remain subject to the
backend's normal expiry, replay protection and current authorization checks.

Source changes require operator activation of Autopilot before these routes and
checks are live. Do not restart the shared runtime from an agent session. When the tool reports `App Data request failed: Not found`, compare the
controller commit from `bun clis/status.ts restart-status --bot-crypto` with
the source revision that implements the route. A 200 from the loopback broker's
`/api/mcp/capabilities/status` alongside a 404 from its
`GET /api/mcp/capabilities/app-data-bindings?sessionId=<calling-session-id>`
can indicate that a fresh tool is talking to an older controller. The route in
current source returns an authorization error or a bindings array, which may
be empty. Verify the binding from the intended session after activation before
retrying any write.

Validation
uses synthetic identities and isolated temporary policy stores; it does not install
live approvals or change NStack data.

```sh
bun test ./src/signing ./src/server/signing-policy-routes.test.ts ./src/session-dispatch/worker-context.test.ts ./src/session-dispatch/session-dispatch-service.test.ts ./src/sessions/session-metadata.test.ts
bun run typecheck
```
