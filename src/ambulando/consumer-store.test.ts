import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AmbulandoConsumerStore } from "./consumer-store";
import { sourceFixture } from "./test-fixture";

test("cursor and admissions survive reopen, dedupe, isolate bindings and retain unknown submission", () => {
  const root = mkdtempSync(join(tmpdir(), "ambulando-consumer-"));
  const path = join(root, "test.sqlite");
  let store = new AmbulandoConsumerStore(path);
  try {
    const f = sourceFixture();
    const source = f.verify();
    const key = `${source.eventId}:${source.rowVersion}:${source.recipientNpub}`;
    store.admitPage(f.binding, "opaque+/cursor=", "3", [source]);
    store.transition(f.binding, key, "pending", "submitting");
    store.close();
    store = new AmbulandoConsumerStore(path);
    store.admitPage(f.binding, "next", "4", [source]);
    expect(store.pending(f.binding)).toHaveLength(1);
    expect(store.pending(f.binding)[0]!.state).toBe("submitting");
    expect(store.state(f.binding)).toEqual({
      cursor: "next",
      accessRevision: "4",
    });
    expect(
      store.pending({ ...f.binding, origin: "https://other.example" }),
    ).toEqual([]);
    expect(() =>
      store.admitPage(f.binding, "bad", "5", [{ ...source, body: "tampered" }]),
    ).toThrow("Admission source changed");
    expect(store.state(f.binding).cursor).toBe("next");
    store.transition(
      f.binding,
      key,
      "submitting",
      "accepted",
      "synthetic-session",
    );
    store.transition(f.binding, key, "accepted", "completed");
    store.reset(f.binding);
    store.admitPage(f.binding, "snapshot", "6", [source]);
    expect(store.pending(f.binding)).toEqual([]);
    store.saveWriteIntent(f.binding, "reply", "hash", '{"a":1}');
    store.close();
    store = new AmbulandoConsumerStore(path);
    expect(store.writeIntent(f.binding, "reply")?.body).toBe('{"a":1}');
    expect(() =>
      store.saveWriteIntent(f.binding, "reply", "hash", '{"a":2}'),
    ).toThrow("Write intent reused");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
