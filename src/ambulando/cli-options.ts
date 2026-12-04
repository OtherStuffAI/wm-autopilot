/** Additional fresh-only command vocabulary. Shared parser still rejects unrelated or misspelled flags. */
export const freshAppCommandOptions: Record<string, string> = {
  "task list": "channel scope cursor limit",
  "task assign": "agent npub unassign",
  "doc get": "",
  "doc update":
    "title body-file base-row-version base-version-id base-body-sha256-hex captured-base-json",
  "file get": "version",
  "goal get": "",
  "goal show": "",
};
