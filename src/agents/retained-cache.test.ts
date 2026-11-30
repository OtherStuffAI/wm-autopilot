import { expect, test } from "bun:test";
import { RetainedCache } from "./retained-cache";

test("LRU lifecycle expires idle payloads and oversized admission removes stale versions", async () => {
  const cache = new RetainedCache<string>(10, 2, 10);
  cache.set("a", "first", 5); cache.set("b", "second", 5);
  expect(cache.get("a")).toBe("first");
  cache.set("c", "third", 5);
  expect(cache.get("b")).toBeUndefined();
  cache.set("a", "oversized", 11);
  expect(cache.get("a")).toBeUndefined();
  expect(cache.metrics().estimatedBytes).toBe(5);
  await Bun.sleep(25);
  expect(cache.metrics().entries).toBe(0);
  expect(cache.metrics().estimatedBytes).toBe(0);
});
