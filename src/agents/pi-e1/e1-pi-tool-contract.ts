/**
 * The complete encrypted-pilot tool surface exposed to the restricted Pi executor.
 *
 * Shared by the launcher (`--tools` allowlist) and the extension (registration), so the model can
 * never see a tool that is not listed here. Every tool maps to one typed Flight Deck MCP action;
 * workspace, channel and thread always come from the server-side session binding.
 *
 * Only the originating thread is readable. Document/task reads are withheld until NStack offers a
 * contract to check the instruction author's live read ACL (the bot must not read as a deputy).
 */
export const E1_PI_TOOLS = Object.freeze([
  {
    name: "flightdeck_thread_read",
    action: "thread_read",
    description: "Read the decrypted messages of the encrypted Flight Deck thread this task came from.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum number of recent messages" },
      },
      additionalProperties: false,
    },
    argumentKeys: ["limit"],
  },
] as const);

export const E1_PI_TOOL_NAMES: readonly string[] = Object.freeze(E1_PI_TOOLS.map((tool) => tool.name));

/** Flight Deck MCP actions reachable from an E1 executor session (read-only in this pilot). */
export const E1_EXECUTOR_ALLOWED_ACTIONS: ReadonlySet<string> = new Set(E1_PI_TOOLS.map((tool) => tool.action));
