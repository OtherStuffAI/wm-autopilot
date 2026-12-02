import { describe, expect, test } from "bun:test";
import { verifyVendoredE1Core } from "./vendor-provenance.ts";

describe("Vendored E1 core provenance & byte-identical digest checker", () => {
  test("matches recorded Tower reviewed-core baseline SHA-256 digests with zero drift", () => {
    const result = verifyVendoredE1Core();
    expect(result.sourceRepo).toBe("wm/tower");
    expect(result.sourceCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.entries.length).toBe(2);
    for (const entry of result.entries) {
      expect(entry.matches).toBe(true);
      expect(entry.actualSha256).toBe(entry.expectedSha256);
    }
    expect(result.ok).toBe(true);
  });
});
