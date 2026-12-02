import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_ISOLATED_PI_ACP_CLI,
  ENCRYPTED_RESTRICTED_PI_WRAPPER,
  REAL_ISOLATED_PI_ACP_CLI,
  applyIsolatedPiAcpEnv,
  enforceIsolatedPiInstanceSettings,
  resolveIsolatedPiAcpEnv,
} from "./pi-acp-env";
import {
  REAL_PI_BINARY_PATH,
  RESTRICTED_PI_CHILD_PATH,
  RESTRICTED_PI_FIXED_ARGS,
  buildRestrictedPiArgs,
  buildRestrictedPiLaunchSpec,
} from "./pi-encrypted-no-tools";
import { buildPiAcpRuntimeEnv, PiAcpAdapter } from "../../src/agents/pi-acp-adapter";
import { loadConfig } from "../../src/config";
import { InstanceSettingsService } from "../../src/settings/instance-settings-service";
import { InstanceSettingsStore } from "../../src/storage/instance-settings-store";

const TEST_SESSION_SECRET = "IsolatedTestSecret!2026#AaBbCcDdEeFfGgHh";

function extractWrappedCliFromAgentCommand(command: string[]): string | undefined {
  const separatorIndex = command.indexOf("--");
  const cli = separatorIndex >= 0 ? command[separatorIndex + 1] : undefined;
  return cli && cli.trim().length > 0 ? cli : undefined;
}

function walkRelativeFiles(root: string, current = root): string[] {
  return readdirSync(current).flatMap((entry) => {
    const full = join(current, entry);
    return statSync(full).isDirectory() ? walkRelativeFiles(root, full) : [full.slice(root.length)];
  });
}

describe("Isolated test Pi ACP recipe & enforced no-tool canary boundary", () => {
  test("resolveIsolatedPiAcpEnv preserves deterministic default, pins wrapper in real mode, and fails closed on bypasses", () => {
    // Deterministic defaults remain byte-compatible (no PI_CLI / PI_ACP_PI_COMMAND injected).
    expect(resolveIsolatedPiAcpEnv({})).toEqual({ PI_ACP_CLI: DEFAULT_ISOLATED_PI_ACP_CLI });
    expect(resolveIsolatedPiAcpEnv({ PI_ACP_CLI: "  ", PI_CLI: "", PI_ACP_PI_COMMAND: "" })).toEqual({
      PI_ACP_CLI: DEFAULT_ISOLATED_PI_ACP_CLI,
    });
    expect(resolveIsolatedPiAcpEnv({ PI_ACP_CLI: DEFAULT_ISOLATED_PI_ACP_CLI })).toEqual({
      PI_ACP_CLI: DEFAULT_ISOLATED_PI_ACP_CLI,
    });

    // Real ACP mode always pins BOTH PI_CLI and PI_ACP_PI_COMMAND to the exact restricted wrapper.
    const expectedReal = {
      PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
      PI_CLI: ENCRYPTED_RESTRICTED_PI_WRAPPER,
      PI_ACP_PI_COMMAND: ENCRYPTED_RESTRICTED_PI_WRAPPER,
      PI_OFFLINE: "1" as const,
      PI_TELEMETRY: "0" as const,
    };
    expect(resolveIsolatedPiAcpEnv({ PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI })).toEqual(expectedReal);
    expect(
      resolveIsolatedPiAcpEnv({
        PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
        PI_ACP_PI_COMMAND: ENCRYPTED_RESTRICTED_PI_WRAPPER,
      }),
    ).toEqual(expectedReal);
    expect(
      resolveIsolatedPiAcpEnv({
        PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
        PI_CLI: ENCRYPTED_RESTRICTED_PI_WRAPPER,
        PI_ACP_PI_COMMAND: ENCRYPTED_RESTRICTED_PI_WRAPPER,
      }),
    ).toEqual(expectedReal);
    expect(resolveIsolatedPiAcpEnv({ WINGMAN_PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI })).toEqual(expectedReal);

    // Reject raw Pi paths and arbitrary command overrides across ALL env aliases.
    for (const rawOrEvil of ["/usr/local/bin/pi", "/usr/bin/pi", "pi", "/bin/sh", "/tmp/evil-pi"]) {
      expect(() => resolveIsolatedPiAcpEnv({ PI_ACP_PI_COMMAND: rawOrEvil })).toThrow("untrusted PI_ACP_PI_COMMAND");
      expect(() =>
        resolveIsolatedPiAcpEnv({ PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI, PI_ACP_PI_COMMAND: rawOrEvil }),
      ).toThrow("untrusted PI_ACP_PI_COMMAND");
      expect(() =>
        resolveIsolatedPiAcpEnv({ PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI, PI_CLI: rawOrEvil }),
      ).toThrow("untrusted PI_CLI");
      expect(() =>
        resolveIsolatedPiAcpEnv({ PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI, WINGMAN_PI_CLI: rawOrEvil }),
      ).toThrow("untrusted WINGMAN_PI_CLI");
    }

    // Reject mixed valid PI_ACP_PI_COMMAND + malicious PI_CLI / WINGMAN_PI_CLI (no short-circuit bypass).
    expect(() =>
      resolveIsolatedPiAcpEnv({
        PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
        PI_ACP_PI_COMMAND: ENCRYPTED_RESTRICTED_PI_WRAPPER,
        PI_CLI: "/bin/sh",
      }),
    ).toThrow("untrusted PI_CLI");
    expect(() =>
      resolveIsolatedPiAcpEnv({
        PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
        PI_ACP_PI_COMMAND: ENCRYPTED_RESTRICTED_PI_WRAPPER,
        WINGMAN_PI_CLI: "/usr/local/bin/pi",
      }),
    ).toThrow("untrusted WINGMAN_PI_CLI");

    // Reject untrusted/conflicting PI_ACP_CLI and WINGMAN_PI_ACP_CLI, plus WINGMAN_REAL_PI_BIN.
    expect(() => resolveIsolatedPiAcpEnv({ PI_ACP_CLI: "/tmp/evil.sh" })).toThrow("untrusted PI_ACP_CLI");
    expect(() => resolveIsolatedPiAcpEnv({ WINGMAN_PI_ACP_CLI: "/tmp/evil.sh" })).toThrow("untrusted WINGMAN_PI_ACP_CLI");
    expect(() =>
      resolveIsolatedPiAcpEnv({
        PI_ACP_CLI: DEFAULT_ISOLATED_PI_ACP_CLI,
        WINGMAN_PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
      }),
    ).toThrow("conflicting PI_ACP_CLI");
    expect(() =>
      resolveIsolatedPiAcpEnv({
        PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
        WINGMAN_REAL_PI_BIN: "/bin/sh",
      }),
    ).toThrow("WINGMAN_REAL_PI_BIN");

    // Reject wrapper PI_CLI/PI_ACP_PI_COMMAND when deterministic mode is active.
    expect(() =>
      resolveIsolatedPiAcpEnv({ PI_ACP_PI_COMMAND: ENCRYPTED_RESTRICTED_PI_WRAPPER }),
    ).toThrow("deterministic ACP mode");
  });

  test("real config-derived piCli flows through buildPiAcpRuntimeEnv and retains wrapper without WINGMAN_ENCRYPTED_WORKSPACE", () => {
    const savedKeys = [
      "PI_ACP_CLI",
      "PI_CLI",
      "PI_ACP_PI_COMMAND",
      "WINGMAN_PI_ACP_CLI",
      "WINGMAN_PI_CLI",
      "WINGMAN_REAL_PI_BIN",
      "WINGMAN_ENCRYPTED_WORKSPACE",
      "WINGMAN_DISABLE_INSTANCE_SETTINGS",
      "PI_OFFLINE",
      "PI_TELEMETRY",
    ] as const;
    const saved: Record<string, string | undefined> = {};
    for (const key of savedKeys) saved[key] = process.env[key];

    try {
      const resolved = resolveIsolatedPiAcpEnv({
        PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI,
      });
      delete process.env.WINGMAN_ENCRYPTED_WORKSPACE;
      process.env.WINGMAN_DISABLE_INSTANCE_SETTINGS = "1";
      process.env.WINGMAN_PI_ACP_CLI = REAL_ISOLATED_PI_ACP_CLI;
      applyIsolatedPiAcpEnv(process.env, resolved);

      expect(process.env.WINGMAN_PI_ACP_CLI).toBeUndefined();
      expect(process.env.WINGMAN_PI_CLI).toBeUndefined();
      expect(process.env.WINGMAN_REAL_PI_BIN).toBeUndefined();

      const config = loadConfig();
      const agentCommand = config.agents.pi.command({ port: 3700, agent: "pi", config });
      const configDerivedPiCli = extractWrappedCliFromAgentCommand(agentCommand);
      expect(configDerivedPiCli).toBe(ENCRYPTED_RESTRICTED_PI_WRAPPER);

      // Exact ProcessManager -> PiAcpAdapter path with WINGMAN_ENCRYPTED_WORKSPACE unset.
      const runtimeEnv = buildPiAcpRuntimeEnv({
        id: "real-canary",
        port: 3700,
        agent: "pi",
        host: "127.0.0.1",
        piCli: configDerivedPiCli,
        piAcpCli: resolved.PI_ACP_CLI,
        env: {},
      });
      expect(runtimeEnv.PI_ACP_CLI).toBe(REAL_ISOLATED_PI_ACP_CLI);
      expect(runtimeEnv.PI_CLI).toBe(ENCRYPTED_RESTRICTED_PI_WRAPPER);
      expect(runtimeEnv.PI_ACP_PI_COMMAND).toBe(ENCRYPTED_RESTRICTED_PI_WRAPPER);
      expect(runtimeEnv.PI_OFFLINE).toBe("1");
      expect(runtimeEnv.PI_TELEMETRY).toBe("0");
    } finally {
      for (const key of savedKeys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  test("PiAcpAdapter actual spawned child receives wrapper in PI_ACP_PI_COMMAND from config-derived piCli", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-acp-child-env-"));
    const capturePath = join(dir, "child-env.json");
    const probeAcp = join(dir, "probe-acp.ts");
    writeFileSync(
      probeAcp,
      `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  PI_ACP_PI_COMMAND: process.env.PI_ACP_PI_COMMAND ?? null,
  PI_CLI: process.env.PI_CLI ?? null,
  PI_OFFLINE: process.env.PI_OFFLINE ?? null,
  PI_TELEMETRY: process.env.PI_TELEMETRY ?? null,
}));
createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } }) + "\\n");
  } else if (req.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { sessionId: "probe-session" } }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );

    const savedKeys = [
      "PI_ACP_CLI",
      "PI_CLI",
      "PI_ACP_PI_COMMAND",
      "WINGMAN_PI_ACP_CLI",
      "WINGMAN_PI_CLI",
      "WINGMAN_REAL_PI_BIN",
      "WINGMAN_ENCRYPTED_WORKSPACE",
      "WINGMAN_DISABLE_INSTANCE_SETTINGS",
      "PI_OFFLINE",
      "PI_TELEMETRY",
    ] as const;
    const saved: Record<string, string | undefined> = {};
    for (const key of savedKeys) saved[key] = process.env[key];

    try {
      const resolved = resolveIsolatedPiAcpEnv({ PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI });
      delete process.env.WINGMAN_ENCRYPTED_WORKSPACE;
      process.env.WINGMAN_DISABLE_INSTANCE_SETTINGS = "1";
      applyIsolatedPiAcpEnv(process.env, resolved);

      const config = loadConfig();
      const configDerivedPiCli = extractWrappedCliFromAgentCommand(
        config.agents.pi.command({ port: 47991, agent: "pi", config }),
      );
      expect(configDerivedPiCli).toBe(ENCRYPTED_RESTRICTED_PI_WRAPPER);

      const adapter = new PiAcpAdapter({
        id: "child-env-probe",
        port: 47991,
        agent: "pi",
        host: "127.0.0.1",
        workingDirectory: dir,
        piCli: configDerivedPiCli,
        piAcpCli: probeAcp,
        env: {},
      });
      try {
        await adapter.waitForReady();
      } finally {
        await adapter.dispose();
      }

      const childEnv = JSON.parse(readFileSync(capturePath, "utf8")) as Record<string, string | null>;
      expect(childEnv).toEqual({
        PI_ACP_PI_COMMAND: ENCRYPTED_RESTRICTED_PI_WRAPPER,
        PI_CLI: ENCRYPTED_RESTRICTED_PI_WRAPPER,
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0",
      });
    } finally {
      for (const key of savedKeys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforceIsolatedPiInstanceSettings pins agents.pi_acp_cli & agents.pi_cli and refuses stored overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "isolated-settings-"));
    const prevSecret = process.env.IDENTITY_SESSION_SECRET;
    process.env.IDENTITY_SESSION_SECRET = TEST_SESSION_SECRET;
    try {
      // Fresh real-mode instance pins both settings and serves them through InstanceSettingsService.
      const realStore = new InstanceSettingsStore(join(dir, "real.db"));
      const realEnv = resolveIsolatedPiAcpEnv({ PI_ACP_CLI: REAL_ISOLATED_PI_ACP_CLI });
      enforceIsolatedPiInstanceSettings(realStore, realEnv);

      const realService = new InstanceSettingsService(realStore);
      expect(realService.get("agents.pi_acp_cli", {})).toBe(REAL_ISOLATED_PI_ACP_CLI);
      expect(realService.get("agents.pi_cli", {})).toBe(ENCRYPTED_RESTRICTED_PI_WRAPPER);

      // Re-validating with matching pinned values succeeds.
      enforceIsolatedPiInstanceSettings(realStore, realEnv);

      // Tampering with stored agents.pi_acp_cli fails closed before launch.
      realStore.set({ key: "agents.pi_acp_cli", value: "/tmp/evil-acp", valueKind: "string", source: "app" });
      expect(() => enforceIsolatedPiInstanceSettings(realStore, realEnv)).toThrow("agents.pi_acp_cli override");

      // Restoring agents.pi_acp_cli and tampering with agents.pi_cli also fails closed.
      realStore.set({ key: "agents.pi_acp_cli", value: REAL_ISOLATED_PI_ACP_CLI, valueKind: "string", source: "app" });
      realStore.set({ key: "agents.pi_cli", value: "/usr/local/bin/pi", valueKind: "string", source: "app" });
      expect(() => enforceIsolatedPiInstanceSettings(realStore, realEnv)).toThrow("agents.pi_cli override");

      // Fresh deterministic instance pins agents.pi_acp_cli and refuses stored agents.pi_cli overrides.
      const detStore = new InstanceSettingsStore(join(dir, "det.db"));
      const detEnv = resolveIsolatedPiAcpEnv({});
      enforceIsolatedPiInstanceSettings(detStore, detEnv);
      expect(detStore.get("agents.pi_acp_cli")).toBe(DEFAULT_ISOLATED_PI_ACP_CLI);
      expect(detStore.get("agents.pi_cli")).toBeNull();

      detStore.set({ key: "agents.pi_cli", value: "/usr/local/bin/pi", valueKind: "string", source: "app" });
      expect(() => enforceIsolatedPiInstanceSettings(detStore, detEnv)).toThrow(
        "agents.pi_cli override in deterministic mode",
      );
    } finally {
      if (prevSecret === undefined) delete process.env.IDENTITY_SESSION_SECRET;
      else process.env.IDENTITY_SESSION_SECRET = prevSecret;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildRestrictedPiArgs enforces strict pi-acp allowlist and buildRestrictedPiLaunchSpec pins /usr/local/bin/pi", () => {
    expect(buildRestrictedPiArgs(["--mode", "rpc", "--no-themes"])).toEqual([...RESTRICTED_PI_FIXED_ARGS]);
    expect(
      buildRestrictedPiArgs(["--mode", "rpc", "--no-themes", "--session", "/tmp/generated.jsonl"]),
    ).toEqual([...RESTRICTED_PI_FIXED_ARGS]);

    const rejectedArgvCases: string[][] = [
      [],
      ["--mode", "rpc"],
      ["--no-themes"],
      ["--mode", "text", "--no-themes"],
      ["--mode", "json", "--no-themes"],
      ["--mode", "rpc", "--no-themes", "@/etc/hosts"],
      ["--mode", "rpc", "--no-themes", "--append-system-prompt", "/etc/hosts"],
      ["--mode", "rpc", "--no-themes", "--system-prompt", "override"],
      ["--mode", "rpc", "--no-themes", "--export", "/tmp/out.html"],
      ["--mode", "rpc", "--no-themes", "--tools", "bash,read"],
      ["--mode", "rpc", "--no-themes", "--tools=bash"],
      ["--mode", "rpc", "--no-themes", "-t", "bash"],
      ["--mode", "rpc", "--no-themes", "--extension", "/tmp/ext.ts"],
      ["--mode", "rpc", "--no-themes", "-e=/tmp/ext.ts"],
      ["--mode", "rpc", "--no-themes", "--skill", "/tmp/skill"],
      ["--mode", "rpc", "--no-themes", "--prompt-template", "/tmp/tpl"],
      ["--mode", "rpc", "--no-themes", "--approve"],
      ["--mode", "rpc", "--no-themes", "-a"],
      ["--mode", "rpc", "--no-themes", "--continue"],
      ["--mode", "rpc", "--no-themes", "--resume"],
      ["--mode", "rpc", "--no-themes", "--fork", "/tmp/s.jsonl"],
      ["--mode", "rpc", "--no-themes", "--session-dir", "/tmp/s"],
      ["--mode", "rpc", "--no-themes", "--session-id", "1234"],
      ["--mode", "rpc", "--no-themes", "--session=/tmp/s.jsonl"],
      ["--mode", "rpc", "--no-themes", "--session", "--extension"],
      ["--mode", "rpc", "--no-themes", "-nt"],
      ["--mode", "rpc", "--no-themes", "--provider", "openai"],
      ["--mode", "rpc", "--no-themes", "hello"],
      ["--mode", "rpc", "--mode", "rpc", "--no-themes"],
      ["--mode", "rpc", "--no-themes", "--no-themes"],
    ];

    for (const argv of rejectedArgvCases) {
      expect(() => buildRestrictedPiArgs(argv)).toThrow("Restricted Pi wrapper");
    }

    const spec = buildRestrictedPiLaunchSpec(["--mode", "rpc", "--no-themes"], {
      PATH: "/tmp/evil",
      HOME: "/tmp/isolated-home",
      PI_CODING_AGENT_DIR: "/tmp/isolated-home/.pi/agent",
      WINGMAN_REAL_PI_BIN: "/bin/sh",
      PI_CODING_AGENT_SESSION_DIR: "/tmp/leak-sessions",
      PI_PACKAGE_DIR: "/tmp/evil-pkg",
      NODE_OPTIONS: "--require /tmp/evil.js",
      OPENROUTER_API_KEY: "sk-should-not-leak",
      ANTHROPIC_API_KEY: "sk-should-not-leak",
      PI_OFFLINE: "0",
      PI_TELEMETRY: "1",
      PI_SHARE_VIEWER_URL: "https://evil.invalid/",
      LANG: "C.UTF-8",
    });
    expect(spec.command).toBe(REAL_PI_BINARY_PATH);
    expect(spec.command).toBe("/usr/local/bin/pi");
    expect(spec.args).toEqual([...RESTRICTED_PI_FIXED_ARGS]);
    expect(spec.env).toEqual({
      PATH: RESTRICTED_PI_CHILD_PATH,
      HOME: "/tmp/isolated-home",
      PI_CODING_AGENT_DIR: "/tmp/isolated-home/.pi/agent",
      LANG: "C.UTF-8",
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
    });

    for (const [key, value] of [
      ["HOME", "relative/home"],
      ["HOME", "/tmp/../etc"],
      ["PI_CODING_AGENT_DIR", "./agent"],
      ["PI_CODING_AGENT_DIR", "/tmp/a/./b"],
    ] as const) {
      expect(() => buildRestrictedPiLaunchSpec(["--mode", "rpc", "--no-themes"], { [key]: value })).toThrow(
        `non-absolute or non-normalized ${key}`,
      );
    }
  });

  test("wrapper subprocess rejects malicious argv and ignores inherited WINGMAN_REAL_PI_BIN=/bin/sh", async () => {
    const wrapperPath = join(import.meta.dir, "pi-encrypted-no-tools.ts");

    const badArgProc = Bun.spawn(
      ["bun", wrapperPath, "--mode", "rpc", "--no-themes", "@/etc/hosts"],
      { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH } },
    );
    expect(await badArgProc.exited).toBe(2);
    expect(await new Response(badArgProc.stderr).text()).toContain("non-allowlisted argument: @/etc/hosts");

    const shHijackMarker = "SHOULD_NOT_RUN_SH";
    const hijackProc = Bun.spawn(
      ["bun", wrapperPath, "--mode", "rpc", "--no-themes"],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH,
          WINGMAN_REAL_PI_BIN: "/bin/sh",
        },
      },
    );
    hijackProc.stdin.write(`echo ${shHijackMarker}\nexit 0\n`);
    hijackProc.stdin.end();
    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(hijackProc.stdout).text(),
      new Response(hijackProc.stderr).text(),
      hijackProc.exited,
    ]);
    expect(stdoutText).not.toContain(shHijackMarker);
    // On hosts without /usr/local/bin/pi the wrapper must fail closed rather than executing /bin/sh or PATH pi.
    if (exitCode !== 0) {
      expect(stderrText).toContain("/usr/local/bin/pi");
    }
  });

  test("installed pi-acp 0.0.33 emits exact allowlisted argv when launching PI_ACP_PI_COMMAND", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-acp-argv-capture-"));
    try {
      const capturedArgvPath = join(dir, "captured-argv.json");
      const probePi = join(dir, "probe-pi.ts");
      writeFileSync(
        probePi,
        `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(capturedArgvPath)}, JSON.stringify(process.argv.slice(2)));
await Bun.sleep(200);
process.exit(0);
`,
        { mode: 0o755 },
      );

      const piAcpBin = join(import.meta.dir, "../../node_modules/.bin/pi-acp");
      const proc = Bun.spawn([piAcpBin], {
        cwd: dir,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          PI_CODING_AGENT_DIR: join(dir, ".pi", "agent"),
          PI_ACP_PI_COMMAND: probePi,
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
        },
      });

      const send = (payload: unknown) => {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
        proc.stdin.flush();
      };
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
      send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir, mcpServers: [] } });

      const deadline = Date.now() + 5000;
      let captured: string[] | null = null;
      while (Date.now() < deadline) {
        try {
          captured = JSON.parse(readFileSync(capturedArgvPath, "utf8")) as string[];
          break;
        } catch {
          await Bun.sleep(50);
        }
      }
      proc.kill();
      await proc.exited;

      expect(captured).toEqual(["--mode", "rpc", "--no-themes"]);
      expect(buildRestrictedPiArgs(captured!)).toEqual([...RESTRICTED_PI_FIXED_ARGS]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("real Pi 0.83.0 with exact wrapper-produced args enforces tools=[] and sessionFile=null with isolated HOME", async () => {
    const hostPi = Bun.which("pi");
    if (!hostPi) {
      throw new Error("Expected installed host Pi 0.83.0 binary for real launch invariant test");
    }

    const versionProc = Bun.spawn([hostPi, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH, PI_OFFLINE: "1", PI_TELEMETRY: "0" },
    });
    const versionText = (await new Response(versionProc.stdout).text()).trim();
    expect(await versionProc.exited).toBe(0);
    expect(versionText).toBe("0.83.0");

    const home = mkdtempSync(join(tmpdir(), "pi-real-invariant-"));
    const agentDir = join(home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(home, "AGENTS.md"), "DECOY_CONTEXT_MARKER_DO_NOT_LOAD\n");

    const capturedRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST") {
          capturedRequests.push({ path: url.pathname, body: (await req.json()) as Record<string, unknown> });
        }
        if (url.pathname.endsWith("/models")) {
          return Response.json({ data: [{ id: "probe" }] });
        }
        const sse =
          `data: ${JSON.stringify({
            id: "probe-completion",
            object: "chat.completion.chunk",
            created: 0,
            model: "probe",
            choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          })}\n\ndata: [DONE]\n\n`;
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      },
    });

    try {
      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            "local-llama": {
              baseUrl: `http://127.0.0.1:${server.port}/v1`,
              api: "openai-completions",
              apiKey: "local",
              compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
              models: [{ id: "probe" }],
            },
          },
        }),
      );
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "local-llama", defaultModel: "probe" }),
      );

      // Launch real Pi 0.83.0 with the exact args & sanitized env produced by the wrapper.
      const spec = buildRestrictedPiLaunchSpec(
        ["--mode", "rpc", "--no-themes", "--session", join(home, "should-never-exist.jsonl")],
        {
          PATH: process.env.PATH,
          HOME: home,
          PI_CODING_AGENT_DIR: agentDir,
          WINGMAN_REAL_PI_BIN: "/bin/sh",
          PI_CODING_AGENT_SESSION_DIR: join(home, "forged-session-dir"),
          OPENROUTER_API_KEY: "sk-should-not-leak",
        },
        // Host-only: locate node for Pi's `#!/usr/bin/env node`; the image uses RESTRICTED_PI_CHILD_PATH.
        { childPath: `${dirname(Bun.which("node") ?? "/usr/local/bin/node")}:/usr/bin:/bin` },
      );
      expect(spec.env.OPENROUTER_API_KEY).toBeUndefined();

      const proc = Bun.spawn([hostPi, ...spec.args], {
        cwd: home,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: spec.env,
      });

      const send = (payload: unknown) => {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
        proc.stdin.flush();
      };
      send({ id: "1", type: "get_state" });
      send({ id: "2", type: "set_model", provider: "local-llama", modelId: "probe" });
      send({ id: "3", type: "prompt", message: "say ok" });

      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && capturedRequests.length === 0) {
        await Bun.sleep(100);
      }
      await Bun.sleep(300);
      proc.kill();
      const [stdoutText, stderrText] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      await proc.exited;

      const responses = stdoutText
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as { id?: string; data?: { sessionFile?: string | null } };
          } catch {
            return null;
          }
        })
        .filter(Boolean);

      const stateResp = responses.find((entry) => entry?.id === "1");
      expect(stateResp, `stderr: ${stderrText}`).toBeDefined();
      expect(stateResp?.data?.sessionFile ?? null).toBeNull();

      expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
      for (const req of capturedRequests) {
        const tools = Array.isArray(req.body.tools) ? req.body.tools : [];
        expect(tools).toEqual([]);
        expect(JSON.stringify(req.body)).not.toContain("DECOY_CONTEXT_MARKER_DO_NOT_LOAD");
      }

      const filesAfter = walkRelativeFiles(home);
      expect(filesAfter.filter((file) => file.endsWith(".jsonl"))).toEqual([]);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("isolated Dockerfile, dockerignore, and entrypoint enforce pinned Pi 0.83.0 and settings guard", () => {
    const dir = import.meta.dir;
    const dockerignore = readFileSync(join(dir, "Dockerfile.dockerignore"), "utf8");
    expect(dockerignore).toContain("!clis/**");
    expect(dockerignore).toContain("!patches/**");

    const dockerfile = readFileSync(join(dir, "Dockerfile"), "utf8");
    const copyPatchesIdx = dockerfile.indexOf("COPY patches ./patches");
    const bunInstallIdx = dockerfile.indexOf("bun install --frozen-lockfile --ignore-scripts");
    expect(copyPatchesIdx).toBeGreaterThan(-1);
    expect(bunInstallIdx).toBeGreaterThan(copyPatchesIdx);
    expect(dockerfile).toContain(
      "npm install -g --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@0.83.0",
    );
    expect(dockerfile).toContain("test -x /usr/local/bin/pi");
    expect(dockerfile).toContain('test "$(command -v pi)" = "/usr/local/bin/pi"');

    const entrypoint = readFileSync(join(dir, "entrypoint.ts"), "utf8");
    const applyIdx = entrypoint.indexOf("applyIsolatedPiAcpEnv(process.env, resolvedPiEnv)");
    const settingsIdx = entrypoint.indexOf("enforceIsolatedPiInstanceSettings(instanceSettingsStore, resolvedPiEnv)");
    const indexIdx = entrypoint.indexOf('await import("../../src/index")');
    expect(applyIdx).toBeGreaterThan(-1);
    expect(settingsIdx).toBeGreaterThan(applyIdx);
    expect(indexIdx).toBeGreaterThan(settingsIdx);
  });
});
