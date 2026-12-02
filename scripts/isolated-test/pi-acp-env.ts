export const DEFAULT_ISOLATED_PI_ACP_CLI = "/app/scripts/isolated-test/deterministic-acp.ts";
export const REAL_ISOLATED_PI_ACP_CLI = "/app/node_modules/.bin/pi-acp";
export const ENCRYPTED_RESTRICTED_PI_WRAPPER = "/app/scripts/isolated-test/pi-encrypted-no-tools.ts";

const ALLOWED_ISOLATED_PI_ACP_CLIS = new Set<string>([
  DEFAULT_ISOLATED_PI_ACP_CLI,
  REAL_ISOLATED_PI_ACP_CLI,
]);

// Real ACP mode in the isolated test image is a NO-TOOL model-setup canary only.
// Raw `pi` paths (/usr/local/bin/pi, /usr/bin/pi, `pi`) are intentionally NOT
// allowlisted: real mode must always route through the exact restricted wrapper.
const ALLOWED_ISOLATED_PI_COMMANDS = new Set<string>([
  ENCRYPTED_RESTRICTED_PI_WRAPPER,
]);

export interface ResolvedIsolatedPiAcpEnv {
  PI_ACP_CLI: string;
  PI_CLI?: string;
  PI_ACP_PI_COMMAND?: string;
  PI_OFFLINE?: "1";
  PI_TELEMETRY?: "0";
}

export interface IsolatedInstanceSettingsStoreLike {
  getRecord(key: string): { key: string; value: string } | null;
  set(input: {
    key: string;
    value: string;
    valueKind?: string;
    source?: "app" | "env_auto_import" | "env_manual_import" | "migration";
    sourceDetail?: string | null;
  }): unknown;
}

/**
 * Resolves and validates Pi ACP launch env for the isolated test container.
 *
 * Policy (fail-closed):
 * - Defaults to `deterministic-acp.ts` with no Pi CLI overrides so the
 *   deterministic release-test harness remains byte-compatible.
 * - Real ACP mode (`PI_ACP_CLI=/app/node_modules/.bin/pi-acp`) unconditionally
 *   pins BOTH `PI_CLI` and `PI_ACP_PI_COMMAND` to `ENCRYPTED_RESTRICTED_PI_WRAPPER`
 *   so config-derived `piCli` in `src/config.ts` / `ProcessManager` / `PiAcpAdapter`
 *   cannot overwrite `PI_ACP_PI_COMMAND` with raw `pi`.
 * - Any incompatible or untrusted `PI_ACP_CLI`, `WINGMAN_PI_ACP_CLI`, `PI_CLI`,
 *   `WINGMAN_PI_CLI`, `PI_ACP_PI_COMMAND`, or `WINGMAN_REAL_PI_BIN` fails closed.
 */
export function resolveIsolatedPiAcpEnv(
  env: Record<string, string | undefined>,
): ResolvedIsolatedPiAcpEnv {
  const realPiBinOverride = env.WINGMAN_REAL_PI_BIN?.trim();
  if (realPiBinOverride) {
    throw new Error(`Isolated test boot rejected WINGMAN_REAL_PI_BIN override: ${realPiBinOverride}`);
  }

  const requestedAcp = env.PI_ACP_CLI?.trim();
  const requestedAliasAcp = env.WINGMAN_PI_ACP_CLI?.trim();

  if (requestedAcp && !ALLOWED_ISOLATED_PI_ACP_CLIS.has(requestedAcp)) {
    throw new Error(`Isolated test boot rejected untrusted PI_ACP_CLI: ${requestedAcp}`);
  }
  if (requestedAliasAcp && !ALLOWED_ISOLATED_PI_ACP_CLIS.has(requestedAliasAcp)) {
    throw new Error(`Isolated test boot rejected untrusted WINGMAN_PI_ACP_CLI: ${requestedAliasAcp}`);
  }
  if (requestedAcp && requestedAliasAcp && requestedAcp !== requestedAliasAcp) {
    throw new Error(
      `Isolated test boot rejected conflicting PI_ACP_CLI (${requestedAcp}) and WINGMAN_PI_ACP_CLI (${requestedAliasAcp})`,
    );
  }

  const piAcpCli = requestedAcp || requestedAliasAcp || DEFAULT_ISOLATED_PI_ACP_CLI;
  const isRealAcpMode = piAcpCli === REAL_ISOLATED_PI_ACP_CLI;

  const piCommandInputs: Array<[string, string | undefined]> = [
    ["PI_ACP_PI_COMMAND", env.PI_ACP_PI_COMMAND],
    ["PI_CLI", env.PI_CLI],
    ["WINGMAN_PI_CLI", env.WINGMAN_PI_CLI],
  ];

  for (const [key, rawValue] of piCommandInputs) {
    const value = rawValue?.trim();
    if (!value) continue;
    if (!ALLOWED_ISOLATED_PI_COMMANDS.has(value)) {
      throw new Error(
        `Isolated test boot rejected untrusted ${key}: ${value} (only ${ENCRYPTED_RESTRICTED_PI_WRAPPER} is allowed)`,
      );
    }
    if (!isRealAcpMode) {
      throw new Error(
        `Isolated test boot rejected ${key} in deterministic ACP mode; set PI_ACP_CLI=${REAL_ISOLATED_PI_ACP_CLI} for real no-tool Pi mode`,
      );
    }
  }

  if (isRealAcpMode) {
    return {
      PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
      PI_CLI: ENCRYPTED_RESTRICTED_PI_WRAPPER,
      PI_ACP_PI_COMMAND: ENCRYPTED_RESTRICTED_PI_WRAPPER,
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
    };
  }

  return { PI_ACP_CLI: DEFAULT_ISOLATED_PI_ACP_CLI };
}

/**
 * Applies the resolved isolated Pi ACP env onto a process environment map and
 * removes stale alias/override variables so `instanceSettingsService` and
 * `loadConfig()` see only the canonical validated values.
 */
export function applyIsolatedPiAcpEnv(
  targetEnv: Record<string, string | undefined>,
  resolved: ResolvedIsolatedPiAcpEnv,
): void {
  delete targetEnv.WINGMAN_PI_ACP_CLI;
  delete targetEnv.WINGMAN_PI_CLI;
  delete targetEnv.WINGMAN_REAL_PI_BIN;

  targetEnv.PI_ACP_CLI = resolved.PI_ACP_CLI;

  if (resolved.PI_CLI && resolved.PI_ACP_PI_COMMAND) {
    targetEnv.PI_CLI = resolved.PI_CLI;
    targetEnv.PI_ACP_PI_COMMAND = resolved.PI_ACP_PI_COMMAND;
    targetEnv.PI_OFFLINE = resolved.PI_OFFLINE ?? "1";
    targetEnv.PI_TELEMETRY = resolved.PI_TELEMETRY ?? "0";
  } else {
    delete targetEnv.PI_CLI;
    delete targetEnv.PI_ACP_PI_COMMAND;
  }
}

function readStoredIsolatedSetting(
  store: IsolatedInstanceSettingsStoreLike,
  key: string,
): { key: string; value: string } | null {
  try {
    return store.getRecord(key);
  } catch (error) {
    throw new Error(
      `Isolated test boot rejected unreadable stored instance setting ${key}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Validates and pins `agents.pi_acp_cli` and `agents.pi_cli` in the isolated
 * test container's own SQLite instance-settings store before `src/index` boots.
 *
 * Any pre-existing stored setting that conflicts with the resolved isolated
 * launch contract fails closed before launching Autopilot. This runs only in
 * the isolated container entrypoint and never touches production settings.
 */
export function enforceIsolatedPiInstanceSettings(
  store: IsolatedInstanceSettingsStoreLike,
  resolved: ResolvedIsolatedPiAcpEnv,
): void {
  const storedAcp = readStoredIsolatedSetting(store, "agents.pi_acp_cli");
  if (storedAcp) {
    if (storedAcp.value !== resolved.PI_ACP_CLI) {
      throw new Error(
        `Isolated test boot rejected stored instance setting agents.pi_acp_cli override: ${storedAcp.value} (expected ${resolved.PI_ACP_CLI})`,
      );
    }
  } else {
    store.set({
      key: "agents.pi_acp_cli",
      value: resolved.PI_ACP_CLI,
      valueKind: "string",
      source: "app",
      sourceDetail: "isolated-test-entrypoint",
    });
  }

  const storedPi = readStoredIsolatedSetting(store, "agents.pi_cli");
  if (resolved.PI_CLI) {
    if (storedPi) {
      if (storedPi.value !== resolved.PI_CLI) {
        throw new Error(
          `Isolated test boot rejected stored instance setting agents.pi_cli override: ${storedPi.value} (expected ${resolved.PI_CLI})`,
        );
      }
    } else {
      store.set({
        key: "agents.pi_cli",
        value: resolved.PI_CLI,
        valueKind: "string",
        source: "app",
        sourceDetail: "isolated-test-entrypoint",
      });
    }
  } else if (storedPi) {
    throw new Error(
      `Isolated test boot rejected stored instance setting agents.pi_cli override in deterministic mode: ${storedPi.value}`,
    );
  }
}
