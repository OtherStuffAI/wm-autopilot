import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { E1_PI_TOOL_POLICY_ENV, E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED, resolvePinnedPiCli } from "./restricted-pi-launcher.ts";
import { E1_TURN_NONCE_ENV, isE1TurnNonce } from "./e1-turn-evidence.ts";

/**
 * Autopilot-side preparation for restricted Pi E1 executor sessions: trusted model config, a private
 * ephemeral Pi agent dir (no host auth.json/settings/sessions), and a minimal pi-acp environment
 * that routes Pi through the production launcher. Nothing here reads model-supplied input.
 */

export const E1_PI_LAUNCHER_PATH = fileURLToPath(new URL("./restricted-pi-launcher.ts", import.meta.url));
export const E1_PI_PROVIDER_NAME = "e1-local";

export interface E1PiModelConfig {
  baseUrl: string;
  modelId: string;
  /** Per-run local inference credential; written only to the private models.json, never argv/logs/prompt. */
  apiKey?: string;
  /** Isolation-run tool policy from `ENC_ISO_PI_TOOL_POLICY` (see restricted-pi-launcher.ts); absent = Pi defaults. */
  toolPolicy?: E1PiToolPolicy;
}

export type E1PiToolPolicy = typeof E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED;

/** Absent or empty is null; only the exact known value is accepted; anything else fails closed (no model call). */
export function parseE1PiToolPolicy(value: string | undefined): E1PiToolPolicy | null {
  if (value === undefined || value === "") return null;
  if (value === E1_PI_TOOL_POLICY_FIRST_REQUEST_REQUIRED) return value;
  throw new Error("ENC_ISO_PI_TOOL_POLICY is invalid");
}

export interface E1PiBinaries {
  nodeBin: string;
  bunBin: string;
  piCli: string;
}

/**
 * Reads the operator-configured local model endpoint for E1 sessions using the isolation harness
 * names (`ENC_ISO_MODEL_BASE_URL`, `ENC_ISO_MODEL_ID`, optional `ENC_ISO_MODEL_KEY_FILE`).
 */
export function readE1PiModelConfig(env: Record<string, string | undefined>): E1PiModelConfig | null {
  const baseUrl = env.ENC_ISO_MODEL_BASE_URL?.trim();
  const modelId = env.ENC_ISO_MODEL_ID?.trim();
  if (!baseUrl || !modelId) return null;
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("ENC_ISO_MODEL_BASE_URL must be http(s)");
  if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(modelId)) throw new Error("ENC_ISO_MODEL_ID is invalid");
  const keyFile = env.ENC_ISO_MODEL_KEY_FILE?.trim();
  const apiKey = keyFile ? readFileSync(keyFile, "utf8").trim() : undefined;
  if (keyFile && !apiKey) throw new Error("ENC_ISO_MODEL_KEY_FILE is empty");
  const toolPolicy = parseE1PiToolPolicy(env.ENC_ISO_PI_TOOL_POLICY);
  return { baseUrl: baseUrl.replace(/\/+$/, ""), modelId, ...(apiKey ? { apiKey } : {}), ...(toolPolicy ? { toolPolicy } : {}) };
}

/** Resolves the pinned Pi CLI and runtimes from operator config, falling back to PATH lookups. */
export function resolveE1PiBinaries(env: Record<string, string | undefined>): E1PiBinaries {
  const piCandidate = env.WINGMAN_E1_PI_CLI?.trim() || Bun.which("pi");
  const nodeBin = env.WINGMAN_E1_NODE?.trim() || Bun.which("node");
  if (!piCandidate || !nodeBin) throw new Error("Restricted Pi requires the pinned pi CLI and node");
  return { piCli: resolvePinnedPiCli(realpathSync(piCandidate)), nodeBin: realpathSync(nodeBin), bunBin: process.execPath };
}

/** Creates a private (0700) ephemeral Pi agent dir holding only the trusted models.json. */
export function prepareE1PiAgentDir(config: E1PiModelConfig, root = tmpdir()): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(root, "wingman-e1-pi-"));
  chmodSync(dir, 0o700);
  const models = {
    providers: {
      [E1_PI_PROVIDER_NAME]: {
        baseUrl: config.baseUrl,
        api: "openai-completions",
        apiKey: config.apiKey ?? "local",
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        models: [{ id: config.modelId }],
      },
    },
  };
  writeFileSync(join(dir, "models.json"), JSON.stringify(models), { mode: 0o600 });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Builds the complete pi-acp process environment; nothing is inherited from the Autopilot process. */
export function buildE1PiAcpEnv(input: {
  binaries: E1PiBinaries;
  agentDir: string;
  model: E1PiModelConfig;
  wingmanUrl: string;
  capability: string;
  sessionId: string;
  /** Per-turn evidence nonce; required with the tool policy and refused without it. */
  turnNonce?: string;
}): Record<string, string> {
  if (input.model.toolPolicy ? !isE1TurnNonce(input.turnNonce) : input.turnNonce !== undefined) throw new Error("Invalid E1 turn nonce");
  return {
    PATH: [dirname(input.binaries.bunBin), dirname(input.binaries.nodeBin), "/usr/bin", "/bin"].join(":"),
    HOME: input.agentDir,
    TMPDIR: input.agentDir,
    PI_ACP_PI_COMMAND: E1_PI_LAUNCHER_PATH,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    WINGMAN_E1_NODE: input.binaries.nodeBin,
    WINGMAN_E1_PI_CLI: input.binaries.piCli,
    WINGMAN_E1_PI_AGENT_DIR: input.agentDir,
    WINGMAN_E1_PI_PROVIDER: E1_PI_PROVIDER_NAME,
    WINGMAN_E1_PI_MODEL: input.model.modelId,
    WINGMAN_URL: input.wingmanUrl,
    WINGMAN_CAPABILITY: input.capability,
    SESSION_ID: input.sessionId,
    ...(input.model.toolPolicy ? { [E1_PI_TOOL_POLICY_ENV]: input.model.toolPolicy, [E1_TURN_NONCE_ENV]: input.turnNonce! } : {}),
  };
}
