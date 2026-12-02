import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceE1ExpectationStore } from "./workspace-e1-expectation-store";

const WS = "11111111-1111-4111-8111-111111111111";
const P1 = "a".repeat(64);
const P2 = "b".repeat(64);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tempStorePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "e1-expectation-"));
  dirs.push(dir);
  return join(dir, "workspace-e1.db");
}

describe("WorkspaceE1ExpectationStore", () => {
  test("unknown workspaces stay standard until a trusted source marks them", () => {
    const store = new WorkspaceE1ExpectationStore(":memory:");
    expect(store.isEncryptedExpected(WS)).toBe(false);
    expect(store.observeServerState(WS, { mode: "standard" })).toEqual({ status: "standard" });
    expect(store.isEncryptedExpected(WS)).toBe(false);
  });

  test("expectation survives restart and is never downgraded by server silence or standard reports", () => {
    const path = tempStorePath();
    const first = new WorkspaceE1ExpectationStore(path);
    first.markVerified({ workspace_uuid: WS, mode: "encrypted_active", policy_generation: 1, policy_event_id: P1, active_epoch: 1 });
    first.close();

    const restarted = new WorkspaceE1ExpectationStore(path);
    expect(restarted.isEncryptedExpected(WS)).toBe(true);
    expect(restarted.verifiedFloor(WS)).toBe(1);
    expect(restarted.observeServerState(WS, { mode: "standard" }).status).toBe("conflict");
    expect(restarted.observeServerState(WS, null).status).toBe("conflict");
    expect(restarted.isEncryptedExpected(WS)).toBe(true);
    restarted.close();
  });

  test("server observations never become cryptographic pins (M5)", () => {
    const store = new WorkspaceE1ExpectationStore(":memory:");
    store.markVerified({ workspace_uuid: WS, mode: "encrypted_active", policy_generation: 2, policy_event_id: P1, active_epoch: 1 });
    // A huge unverified generation is observed but does not raise the restore floor.
    expect(store.observeServerState(WS, { mode: "encrypted_active", policy_generation: 999_999, policy_event_id: P2 }).status).toBe("encrypted");
    expect(store.verifiedFloor(WS)).toBe(2);
    // Below the verified pin, or a different event at the pin, is a conflict.
    expect(store.observeServerState(WS, { mode: "encrypted_active", policy_generation: 1 })).toMatchObject({ status: "conflict", reason: "server_policy_generation_rollback" });
    expect(store.observeServerState(WS, { mode: "encrypted_active", policy_generation: 2, policy_event_id: P2 })).toMatchObject({ status: "conflict", reason: "server_policy_equivocation" });
    // Observed paused is stricter and recorded; it is not a pin either.
    expect(store.observeServerState(WS, { mode: "encrypted_paused", policy_generation: 3 })).toMatchObject({ status: "encrypted", expectation: { observed_mode: "encrypted_paused", verified_policy_generation: 2 } });
    // Verified pins only move forward and refuse equivocation.
    expect(store.markVerified({ workspace_uuid: WS, mode: "encrypted_active", policy_generation: 1, policy_event_id: P2, active_epoch: 1 }).verified_policy_generation).toBe(2);
    expect(() => store.markVerified({ workspace_uuid: WS, mode: "encrypted_active", policy_generation: 2, policy_event_id: P2, active_epoch: 1 })).toThrow();
  });

  test("first mark notifies once from either source", () => {
    const store = new WorkspaceE1ExpectationStore(":memory:");
    const marked: string[] = [];
    store.setFirstMarkListener((ws) => marked.push(ws));
    store.observeServerState(WS, { mode: "encrypted_active", policy_generation: 1 });
    store.observeServerState(WS, { mode: "encrypted_active", policy_generation: 2 });
    store.markVerified({ workspace_uuid: WS, mode: "encrypted_active", policy_generation: 1, policy_event_id: P1, active_epoch: 1 });
    expect(marked).toEqual([WS]);
  });

  test("persists opaque identifiers only", () => {
    const path = tempStorePath();
    const store = new WorkspaceE1ExpectationStore(path);
    store.markVerified({ workspace_uuid: WS, mode: "encrypted_active", policy_generation: 1, policy_event_id: P1, active_epoch: 1 });
    store.close();
    const dir = join(path, "..");
    const bytes = readdirSync(dir).map((name) => readFileSync(join(dir, name)).toString("latin1")).join("");
    expect(bytes).toContain(WS);
    expect(bytes).not.toMatch(/key_b64url|nstack-key-bag|plaintext/);
  });
});

describe("WorkspaceE1ExpectationStore v1 migration", () => {
  test("v1 sticky workspaces stay encrypted (paused, floor 0) after upgrade; never standard", () => {
    const path = tempStorePath();
    const { Database } = require("bun:sqlite");
    const old = new Database(path);
    old.exec(`CREATE TABLE e1_workspace_expectations (workspace_uuid TEXT PRIMARY KEY, mode TEXT NOT NULL, policy_generation INTEGER NOT NULL,
      policy_event_id TEXT, active_epoch INTEGER, epoch_event_id TEXT, source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    old.query("INSERT INTO e1_workspace_expectations VALUES (?, 'encrypted_active', 999999, ?, 1, NULL, 'server_state', ?, ?)")
      .run(WS, P1, "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
    old.close();

    const store = new WorkspaceE1ExpectationStore(path);
    expect(store.isEncryptedExpected(WS)).toBe(true);
    expect(store.verifiedFloor(WS)).toBe(0); // unverified legacy generation is not a floor
    expect(store.get(WS)).toMatchObject({ observed_mode: "encrypted_paused", observed_policy_generation: 999999, verified_policy_event_id: null });
    expect(store.observeServerState(WS, { mode: "standard" }).status).toBe("conflict");
    // Reopening is idempotent and keeps the v1 table untouched.
    store.close();
    const again = new WorkspaceE1ExpectationStore(path);
    expect(again.isEncryptedExpected(WS)).toBe(true);
    again.close();
  });
});
