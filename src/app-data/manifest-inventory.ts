import { z } from "zod";

const version = z.number().int().min(0).max(2147483647);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const errorSchema = z.object({ code: z.string().regex(/^[a-z_]{1,80}$/) }).strict();
const pageSchema = z.object({
  approved_head: version,
  all_head: version,
  snapshot: digest,
  staged: z.array(z.object({
    manifest_version: version.positive(),
    checksum: digest,
  }).strict()).max(100),
  next_after_version: version.positive().nullable(),
}).strict();
type Page = z.infer<typeof pageSchema>;

export function inventoryQueryAllowed(url: URL, method: string): boolean {
  if (method !== "GET" || url.href.includes("#") || url.username || url.password) return false;
  const query = url.searchParams;
  if (url.search !== "?" + query.toString() || query.get("status") !== "staged") return false;
  for (const key of query.keys()) {
    if (!["status", "limit", "after_version", "snapshot"].includes(key) || query.getAll(key).length !== 1) return false;
  }
  if (!/^(?:[1-9][0-9]?|100)$/.test(query.get("limit") ?? "50")) return false;
  const after = query.get("after_version");
  const snapshot = query.get("snapshot");
  return after === null ? snapshot === null :
    /^[1-9][0-9]{0,9}$/.test(after) && Number(after) <= 2147483647 && digest.safeParse(snapshot).success;
}

export async function readManifestInventory(get: (suffix: string) => Promise<Response>, limit = 50): Promise<Page> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid inventory limit");
  for (let attempt = 0; attempt < 3; attempt++) {
    let first: Page | undefined;
    const staged: Page["staged"] = [];
    let cursor = "";
    for (let index = 0; index < 100; index++) {
      const response = await get(`/manifests?status=staged&limit=${limit}${cursor}`);
      const data = await response.json();
      if (response.status !== 200) {
        const code = errorSchema.safeParse(data).data?.code;
        if (response.status === 409 && code === "manifest_snapshot_changed") break;
        throw new Error(`Inventory HTTP ${response.status}: ${code ?? "unexpected_response"}`);
      }
      const parsed = pageSchema.safeParse(data);
      if (!parsed.success) throw new Error("Malformed manifest inventory");
      const page = parsed.data;
      first ??= page;
      const start = first.approved_head + staged.length;
      const end = start + page.staged.length;
      if (page.snapshot !== first.snapshot || page.approved_head !== first.approved_head ||
          page.all_head !== first.all_head || page.staged.length !== Math.min(limit, first.all_head - start) ||
          page.staged.some((row, i) => row.manifest_version !== start + i + 1) ||
          page.next_after_version !== (end < first.all_head ? end : null)) {
        throw new Error("Incomplete or inconsistent manifest inventory");
      }
      staged.push(...page.staged);
      if (page.next_after_version === null) return { ...page, staged };
      cursor = `&after_version=${end}&snapshot=${first.snapshot}`;
      if (index === 99) throw new Error("Manifest inventory page limit exceeded");
    }
  }
  throw new Error("manifest_snapshot_changed");
}
