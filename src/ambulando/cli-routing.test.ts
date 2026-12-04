import { test, expect } from "bun:test";

(process.env.WINGMAN_ISOLATED_RUNTIME_TESTS === "1" ? test : test.skip)(
  "actual CLI parser sends fresh plural task and assignment commands only to the own-child helper",
  async () => {
    const { runFlightDeckPgCli } = await import("../flightdeck-pg/cli");
    const names = [
        "SESSION_ID",
        "WINGMAN_URL",
        "WINGMAN_BROKER_URL",
        "WINGMAN_CAPABILITY",
      ] as const,
      prior = Object.fromEntries(names.map((name) => [name, Bun.env[name]]));
    Object.assign(Bun.env, {
      SESSION_ID: crypto.randomUUID(),
      WINGMAN_URL: "https://synthetic-host.example",
      WINGMAN_BROKER_URL: "https://synthetic-host.example",
      WINGMAN_CAPABILITY: "synthetic-child-token",
    });
    const calls: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (input: any, init: any) => {
      const request = new Request(input, init);
      expect(request.url).toBe(
        "https://synthetic-host.example/api/mcp/wingman/flightdeck",
      );
      expect(request.headers.get("authorization")).toBe(
        "Bearer synthetic-child-token",
      );
      const body = (await request.json()) as Record<string, unknown>;
      calls.push(body);
      return Response.json(
        body.action === "context"
          ? {
              transportProfile: "fresh_app",
              workspace: {
                backendBaseUrl: "https://synthetic-core.example",
                sourceAppNpub: "synthetic-app",
              },
            }
          : { ok: true, result: body },
      );
    }) as typeof fetch;
    try {
      expect(
        (await runFlightDeckPgCli(["tasks", "list", "--json"], { fetchImpl }))
          .exitCode,
      ).toBe(0);
      expect(calls.at(-1)?.action).toBe("task_list");
      expect(
        (
          await runFlightDeckPgCli(
            ["task", "assign", "task-id", "--unassign", "--json"],
            { fetchImpl },
          )
        ).exitCode,
      ).toBe(0);
      expect(calls.at(-1)?.assigneeNpub).toBeNull();
      expect(
        (
          await runFlightDeckPgCli(
            ["task", "assign", "task-id", "--agent", "actor-id", "--json"],
            { fetchImpl },
          )
        ).exitCode,
      ).toBe(0);
      expect(calls.at(-1)?.assigneeActorId).toBe("actor-id");
      expect(
        (
          await runFlightDeckPgCli(["goal", "get", "file-id", "--json"], {
            fetchImpl,
          })
        ).exitCode,
      ).toBe(0);
      expect(calls.at(-1)?.action).toBe("goal_get");
      expect(
        (
          await runFlightDeckPgCli(
            ["tasks", "list", "--scope", "other", "--json"],
            { fetchImpl },
          )
        ).exitCode,
      ).toBe(1);
      expect(calls.at(-1)?.action).toBe("context");
    } finally {
      for (const name of names) {
        if (prior[name] === undefined) delete Bun.env[name];
        else Bun.env[name] = prior[name];
      }
    }
  },
);
