#!/usr/bin/env bun
/**
 * Enforced restricted Pi launcher for the isolated no-tool real-model canary.
 *
 * Verified against installed `pi-acp@0.0.33` (`PiRpcProcess.spawn`):
 *   - newSession:     ["--mode", "rpc", "--no-themes"]
 *   - restoreSession: ["--mode", "rpc", "--no-themes", "--session", <path>]
 *
 * Security invariants:
 * - Always executes the exact pinned image binary `/usr/local/bin/pi` (never
 *   reads `WINGMAN_REAL_PI_BIN`, `PI_CLI`, or `PATH`).
 * - Uses a strict argument ALLOWLIST matching only `pi-acp@0.0.33` RPC launch
 *   arguments (`--mode rpc`, `--no-themes`, plus optional `--session <path>`
 *   which is dropped). Every other flag, subcommand, `@file`, or positional
 *   argument is rejected fail-closed.
 * - Builds the child environment from a strict ALLOWLIST: fixed `PATH`,
 *   absolute `HOME` / `PI_CODING_AGENT_DIR`, locale/timezone, and forced
 *   `PI_OFFLINE=1` / `PI_TELEMETRY=0`. Everything else (provider API keys,
 *   `NODE_OPTIONS`, `PI_CODING_AGENT_SESSION_DIR`, `PI_PACKAGE_DIR`,
 *   `WINGMAN_REAL_PI_BIN`, ...) is dropped. Model endpoints/keys for the no-tool
 *   canary come only from `models.json` inside the isolated agent dir.
 * - Unconditionally forces Pi 0.83.0's `--no-tools`, `--no-builtin-tools`,
 *   `--no-session`, `--no-extensions`, `--no-skills`, `--no-prompt-templates`,
 *   `--no-context-files`, `--no-themes`, `--no-approve`, `--offline`, and
 *   `--mode rpc` so no tools, disk session journals, extensions, skills,
 *   prompt templates, context files, project trust, or startup network calls
 *   are ever enabled.
 */

export const REAL_PI_BINARY_PATH = "/usr/local/bin/pi";

export const RESTRICTED_PI_FIXED_ARGS = [
  "--no-tools",
  "--no-builtin-tools",
  "--no-session",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-context-files",
  "--no-themes",
  "--no-approve",
  "--offline",
  "--mode",
  "rpc",
] as const;

export const RESTRICTED_PI_CHILD_PATH = "/usr/local/bin:/usr/bin:/bin";

const ABSOLUTE_PATH_CHILD_ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR"] as const;
const PASSTHROUGH_CHILD_ENV_KEYS = ["LANG", "LC_ALL", "TZ"] as const;

export interface RestrictedPiLaunchSpec {
  command: typeof REAL_PI_BINARY_PATH;
  args: string[];
  env: Record<string, string>;
}

/**
 * Validates incoming arguments from `pi-acp@0.0.33` against a strict allowlist
 * and returns the fixed restricted Pi 0.83.0 RPC argument vector.
 */
export function buildRestrictedPiArgs(incomingArgs: readonly string[]): string[] {
  let sawModeRpc = false;
  let sawNoThemes = false;
  let sawSession = false;

  for (let i = 0; i < incomingArgs.length; i += 1) {
    const arg = incomingArgs[i]!;

    if (arg === "--mode") {
      if (sawModeRpc) {
        throw new Error("Restricted Pi wrapper rejected duplicate --mode argument");
      }
      const modeValue = incomingArgs[i + 1];
      if (modeValue !== "rpc") {
        throw new Error(
          `Restricted Pi wrapper requires "--mode rpc" (received: ${modeValue ?? "<missing>"})`,
        );
      }
      sawModeRpc = true;
      i += 1;
      continue;
    }

    if (arg === "--no-themes") {
      if (sawNoThemes) {
        throw new Error("Restricted Pi wrapper rejected duplicate --no-themes argument");
      }
      sawNoThemes = true;
      continue;
    }

    if (arg === "--session") {
      if (sawSession) {
        throw new Error("Restricted Pi wrapper rejected duplicate --session argument");
      }
      const sessionPath = incomingArgs[i + 1];
      if (!sessionPath || sessionPath.startsWith("-") || sessionPath.startsWith("@")) {
        throw new Error(
          `Restricted Pi wrapper rejected malformed --session value: ${sessionPath ?? "<missing>"}`,
        );
      }
      // Drop pi-acp's generated/stored session path so Pi stays strictly ephemeral (--no-session).
      sawSession = true;
      i += 1;
      continue;
    }

    throw new Error(`Restricted Pi wrapper rejected non-allowlisted argument: ${arg}`);
  }

  if (!sawModeRpc || !sawNoThemes) {
    throw new Error(
      "Restricted Pi wrapper requires pi-acp RPC launch arguments (--mode rpc --no-themes)",
    );
  }

  return [...RESTRICTED_PI_FIXED_ARGS];
}

function requireNormalizedAbsolutePath(key: string, value: string): string {
  if (!value.startsWith("/") || value.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error(`Restricted Pi wrapper rejected non-absolute or non-normalized ${key}: ${value}`);
  }
  return value;
}

/**
 * Builds the exact process launch specification for `/usr/local/bin/pi`.
 * The child env is allowlisted; `childPath` exists only so host tests can
 * locate `node` and is never read from the environment.
 */
export function buildRestrictedPiLaunchSpec(
  incomingArgs: readonly string[],
  env: Record<string, string | undefined> = process.env,
  options: { childPath?: string } = {},
): RestrictedPiLaunchSpec {
  const args = buildRestrictedPiArgs(incomingArgs);
  const childEnv: Record<string, string> = { PATH: options.childPath ?? RESTRICTED_PI_CHILD_PATH };
  for (const key of ABSOLUTE_PATH_CHILD_ENV_KEYS) {
    const value = env[key];
    if (value) childEnv[key] = requireNormalizedAbsolutePath(key, value);
  }
  for (const key of PASSTHROUGH_CHILD_ENV_KEYS) {
    const value = env[key];
    if (value) childEnv[key] = value;
  }
  childEnv.PI_OFFLINE = "1";
  childEnv.PI_TELEMETRY = "0";
  return {
    command: REAL_PI_BINARY_PATH,
    args,
    env: childEnv,
  };
}

if (import.meta.main) {
  let spec: RestrictedPiLaunchSpec;
  try {
    spec = buildRestrictedPiLaunchSpec(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }

  try {
    const proc = Bun.spawn([spec.command, ...spec.args], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: spec.env,
    });
    process.exit(await proc.exited);
  } catch (error) {
    process.stderr.write(
      `Restricted Pi wrapper failed to execute ${spec.command}: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    process.exit(127);
  }
}
