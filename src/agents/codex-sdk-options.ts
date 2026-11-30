import type { CodexOptions } from "@openai/codex-sdk";
import type { AdapterSessionContext } from "./agent-adapter";
import { buildCodexRuntimeEnv } from "./codex-runtime-env";

/** Resolve the existing CLI/environment contract for the direct SDK. */
export function buildCodexSdkOptions(context: AdapterSessionContext): CodexOptions {
  const env = buildCodexRuntimeEnv(process.env, context.env);
  const apiKey = env.CODEX_API_KEY || env.OPENAI_API_KEY || "";
  const baseUrl = env.OPENAI_BASE_URL || undefined;

  // Use the same codex binary the agentapi path resolves on PATH (e.g. a
  // pinned ~/.bun/bin/codex), not the older binary bundled inside
  // @openai/codex-sdk — the bundled one can lag behind the models configured
  // in ~/.codex/config.toml and fail every turn with "requires a newer
  // version of Codex".
  const codexCli = context.codexCli || env.CODEX_CLI || process.env.CODEX_CLI || "codex";
  const codexPathOverride = Bun.which(codexCli) ?? codexCli;

  const codexOptions: CodexOptions = {
    apiKey: apiKey || undefined,
    baseUrl,
    codexPathOverride,
    env,
  };
  // `--config` overrides (Wingman MCP server, billing auth, etc.) that the
  // agentapi path would pass as `-c` flags. Without these the native SDK
  // session would lose MCP tools and credits billing auth.
  if (context.codexConfig) {
    codexOptions.config = context.codexConfig as CodexOptions["config"];
  }

  return codexOptions;
}
