#!/usr/bin/env bun
/**
 * Production restricted Pi launcher for encrypted (E1) executor sessions.
 *
 * pi-acp spawns `PI_ACP_PI_COMMAND` with `--mode rpc --no-themes [--session <path>]`. This launcher
 * accepts exactly that shape (dropping any session path), refuses everything else, and starts the
 * pinned real Pi 0.83.0 CLI with built-in tools, sessions, discovery, context files, approvals and
 * startup network disabled. The only tools are the reviewed extension's typed Flight Deck reads.
 * Pi's environment is rebuilt from an allowlist so no host credentials or auth stores leak in.
 */
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { E1_PI_TOOL_NAMES } from "./e1-pi-tool-contract.ts";
import { E1_TURN_NONCE_ENV, isE1TurnNonce } from "./e1-turn-evidence.ts";

export const PINNED_PI_VERSION = "0.83.0";

/**
 * Isolation-run tool policy (trusted launcher env only; never model-supplied). Exactly `first_request_required`
 * makes the reviewed extension require a tool call on the first model request of the turn (temperature 0);
 * absent keeps today's requests byte-identical; any other value refuses the launch.
 */
export const E1_PI_TOOL_POLICY_ENV = "WINGMAN_E1_PI_TOOL_POLICY";
export const E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED = "first_request_required";
export const E1_PI_EXTENSION_PATH = fileURLToPath(new URL("./flightdeck-e1-extension.ts", import.meta.url));
const PI_CLI_SUFFIX = `${sep}@earendil-works${sep}pi-coding-agent${sep}dist${sep}cli.js`;
const NAME_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/;
const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):\d{1,5}$/;

export class RestrictedPiLaunchError extends Error {}

export interface RestrictedPiLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

function required(env: Record<string, string | undefined>, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new RestrictedPiLaunchError(`${key} is required for the restricted Pi launcher`);
  return value;
}

/** Accepts only the argument shape pi-acp 0.0.33 produces; any other flag is refused. */
export function assertPiAcpArguments(argv: readonly string[]): void {
  const [mode, rpc, themes, ...rest] = argv;
  if (mode !== "--mode" || rpc !== "rpc" || themes !== "--no-themes") {
    throw new RestrictedPiLaunchError("Restricted Pi accepts only `--mode rpc --no-themes`");
  }
  if (rest.length === 0) return;
  if (rest.length === 2 && rest[0] === "--session" && typeof rest[1] === "string") return;
  throw new RestrictedPiLaunchError("Restricted Pi refuses additional arguments");
}

/** Resolves and verifies the pinned Pi CLI entrypoint (real file, expected package and version). */
export function resolvePinnedPiCli(candidate: string): string {
  if (!isAbsolute(candidate)) throw new RestrictedPiLaunchError("Pi CLI path must be absolute");
  const real = realpathSync(candidate);
  if (!real.endsWith(PI_CLI_SUFFIX)) throw new RestrictedPiLaunchError("Pi CLI must be @earendil-works/pi-coding-agent/dist/cli.js");
  const pkg = JSON.parse(readFileSync(join(dirname(dirname(real)), "package.json"), "utf8")) as { name?: string; version?: string };
  if (pkg.name !== "@earendil-works/pi-coding-agent" || pkg.version !== PINNED_PI_VERSION) {
    throw new RestrictedPiLaunchError(`Pi CLI must be @earendil-works/pi-coding-agent@${PINNED_PI_VERSION}`);
  }
  return real;
}

function assertExecutable(path: string, label: string): void {
  if (!isAbsolute(path)) throw new RestrictedPiLaunchError(`${label} must be an absolute path`);
  accessSync(path, constants.X_OK);
}

function assertPrivateAgentDir(path: string): void {
  if (!isAbsolute(path) || !statSync(path).isDirectory()) throw new RestrictedPiLaunchError("Pi agent dir must be an absolute directory");
  if ((statSync(path).mode & 0o077) !== 0) throw new RestrictedPiLaunchError("Pi agent dir must not be group/world accessible");
  if (!existsSync(join(path, "models.json"))) throw new RestrictedPiLaunchError("Pi agent dir must contain the trusted models.json");
}

export function buildRestrictedPiLaunch(argv: readonly string[], env: Record<string, string | undefined>): RestrictedPiLaunch {
  assertPiAcpArguments(argv);
  const node = required(env, "WINGMAN_E1_NODE");
  assertExecutable(node, "WINGMAN_E1_NODE");
  const cli = resolvePinnedPiCli(required(env, "WINGMAN_E1_PI_CLI"));
  const agentDir = required(env, "WINGMAN_E1_PI_AGENT_DIR");
  assertPrivateAgentDir(agentDir);
  const provider = required(env, "WINGMAN_E1_PI_PROVIDER");
  const model = required(env, "WINGMAN_E1_PI_MODEL");
  if (!NAME_PATTERN.test(provider) || !NAME_PATTERN.test(model)) throw new RestrictedPiLaunchError("Invalid Pi provider or model id");
  const wingmanUrl = required(env, "WINGMAN_URL");
  if (!LOOPBACK_URL.test(wingmanUrl)) throw new RestrictedPiLaunchError("WINGMAN_URL must be a loopback Autopilot URL");
  const toolPolicy = env[E1_PI_TOOL_POLICY_ENV];
  if (toolPolicy !== undefined && toolPolicy !== E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED) {
    throw new RestrictedPiLaunchError("Invalid E1 Pi tool policy");
  }
  // The per-turn evidence nonce travels only with the policy, in the exact 64-hex format.
  const turnNonce = env[E1_TURN_NONCE_ENV];
  if (toolPolicy ? !isE1TurnNonce(turnNonce) : turnNonce !== undefined) {
    throw new RestrictedPiLaunchError("Invalid E1 turn nonce");
  }

  return {
    command: node,
    args: [
      cli,
      "--mode", "rpc",
      "--no-themes",
      "--no-session",
      "--no-builtin-tools",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-approve",
      "--offline",
      "-e", E1_PI_EXTENSION_PATH,
      "--tools", E1_PI_TOOL_NAMES.join(","),
      "--provider", provider,
      "--model", model,
    ],
    env: {
      PATH: [dirname(node), "/usr/bin", "/bin"].join(":"),
      HOME: agentDir,
      TMPDIR: agentDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
      WINGMAN_URL: wingmanUrl,
      WINGMAN_CAPABILITY: required(env, "WINGMAN_CAPABILITY"),
      SESSION_ID: required(env, "SESSION_ID"),
      ...(toolPolicy ? { [E1_PI_TOOL_POLICY_ENV]: toolPolicy, [E1_TURN_NONCE_ENV]: turnNonce! } : {}),
    },
  };
}

if (import.meta.main) {
  let launch: RestrictedPiLaunch;
  try {
    launch = buildRestrictedPiLaunch(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`restricted-pi-launcher: ${error instanceof Error ? error.message : "launch refused"}\n`);
    process.exit(64);
  }
  const child = Bun.spawn([launch.command, ...launch.args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: launch.env,
    cwd: launch.env.HOME,
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => child.kill(signal));
  }
  process.exit(await child.exited);
}
