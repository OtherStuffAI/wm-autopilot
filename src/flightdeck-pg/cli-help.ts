import { contextCliHelp } from "./context-cli.ts";

export function usageText(): string {
  return `${contextCliHelp}

Ambulando Flight Deck CLI (wingman compatible)

Usage:
  ambulando flightdeck context --json
  ambulando flightdeck status --json
  ambulando flightdeck scopes list --workspace <workspace-id> --json
  ambulando flightdeck channels list --workspace <workspace-id> --scope <scope-id> --json
  ambulando flightdeck channel show <channel-id> --workspace <workspace-id> --json
  ambulando flightdeck message show <message-id> --workspace <workspace-id> --json
    Resolves channel#message chat references to their canonical thread.
  ambulando flightdeck threads list --workspace <workspace-id> --channel <channel-id> --json
  ambulando flightdeck docs list --workspace <workspace-id> --channel <channel-id> --json
  ambulando flightdeck files list --workspace <workspace-id> --channel <channel-id> --json
  ambulando flightdeck attachment download <storage-id> --message <message-id> --workspace <workspace-id> --out ./image.png --json
    Verifies source-message attachment membership, uses authenticated storage, refuses overwrite.
    Then use the harness image reader on the saved path (Claude Read; Codex view_image).
  ambulando flightdeck workspaces list --json
    Global workspace listing may be denied in a bound session. Discover channels inside its workspace/scope instead.
  ambulando flightdeck tasks list --workspace <workspace-id> --channel <channel-id> [--cursor <opaque-cursor>] [--limit 100] --json
  ambulando flightdeck task show <task-id> --workspace <workspace-id> --json
  ambulando flightdeck task comment <task-id> --workspace <workspace-id> --body "..." --json
  ambulando flightdeck task state <task-id> --workspace <workspace-id> --state in_progress --json
  ambulando flightdeck task move <task-id> --workspace <workspace-id> --destination-channel <channel-id> [--destination-scope <scope-id>] --json
  ambulando flightdeck thread read <thread-id> --workspace <workspace-id> --channel <channel-id> [--limit <page-size>] --json
    Reads all effective transcript pages; --limit is page size (1–500, default 200), not a total cap.
  ambulando flightdeck task comments <task-id> --workspace <workspace-id> [--cursor <cursor>] [--all] --json
  ambulando flightdeck doc comments <doc-id> --workspace <workspace-id> [--cursor <cursor>] [--all] --json
    Single-page output explicitly reports partial/complete. --all fails on repeated rows/cursors.
  ambulando flightdeck thread create --workspace <workspace-id> --channel <channel-id> --body "..." --json
  ambulando flightdeck thread rename <thread-id> --workspace <workspace-id> --title "..." --json
  ambulando flightdeck file download <file-id> --workspace <workspace-id> --out ./file.bin --json
    Verifies size and SHA-256; refuses to overwrite existing output.
  ambulando flightdeck chat reply --workspace <workspace-id> --channel <channel-id> --thread <thread-id> --body "..." --json
    Chat replies and task/document comments accept --mentions-json '[{"type":"agent","npub":"npub1…","label":"Name"}]' (visible canonical tags are added from the same entries).
  ambulando flightdeck doc create --workspace <workspace-id> --channel <channel-id> --title "..." --body-file file.md --json
  ambulando flightdeck doc download <doc-ref> --workspace <workspace-id> --out ./tmp/design.md --json
  ambulando flightdeck doc move <doc-id> --workspace <workspace-id> --destination-channel <channel-id> [--destination-scope <scope-id>] --json
  ambulando flightdeck attachment blossom <storage-id> --message <message-id> --workspace <workspace-id> --json
  ambulando flightdeck attachment publish <storage-id> --message <message-id> --public --workspace <workspace-id> --json
  ambulando flightdeck attachment unpublish <storage-id> --message <message-id> --workspace <workspace-id> --json
  ambulando flightdeck file blossom <file-id> --workspace <workspace-id> --json
  ambulando flightdeck file publish <file-id> --version <version-id> --public --workspace <workspace-id> --json
  ambulando flightdeck file unpublish <file-id> --version <version-id> --workspace <workspace-id> --json
  ambulando flightdeck file upload --workspace <workspace-id> --channel <channel-id> --path ./artifact.png --json
  ambulando flightdeck workroom show <workroom-id> --workspace <workspace-id> --json
  ambulando flightdeck workroom event <workroom-id> --workspace <workspace-id> --type pr_ready --title "PR ready" --json
  ambulando flightdeck workroom link <workroom-id> --workspace <workspace-id> --link-type pull_request --target-type pull_request --external-url https://github.com/org/repo/pull/1 --json
  ambulando flightdeck workroom approval-request <workroom-id> --workspace <workspace-id> --repo org/repo --to-branch deployed --commit abc123 --json

Agent sessions automatically use the capability broker and hydrate omitted
Tower, app, workspace, channel, thread, task, and scope values from dispatch
context. Use --bot-crypto to require broker mode explicitly. --key and
WINGMAN_NSEC are operator-only.`;
}
