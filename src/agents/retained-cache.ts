/** LRU bounds retained values, not transient parser/caller allocations. */
export class RetainedCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number; at: number }>();
  private bytes = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  evictions = 0;
  oversized = 0;

  constructor(readonly maxBytes: number, readonly maxEntries: number, readonly ttlMs: number) {}

  get(key: string): T | undefined {
    this.expire();
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    entry.at = Date.now();
    this.entries.set(key, entry);
    this.scheduleExpiry();
    return entry.value;
  }

  set(key: string, value: T, bytes: number): void {
    this.delete(key);
    this.expire();
    if (bytes > this.maxBytes) { this.oversized += 1; return; }
    this.entries.set(key, { value, bytes, at: Date.now() });
    this.bytes += bytes;
    while (this.bytes > this.maxBytes || this.entries.size > this.maxEntries) {
      this.delete(this.entries.keys().next().value!);
      this.evictions += 1;
    }
    this.scheduleExpiry();
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry) this.bytes -= entry.bytes;
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear(); this.bytes = 0;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
  }

  private scheduleExpiry(): void {
    if (this.expiryTimer) return;
    const first = this.entries.values().next().value;
    if (!first) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.expire();
      this.scheduleExpiry();
    }, Math.max(1, first.at + this.ttlMs - Date.now()));
    this.expiryTimer.unref();
  }

  metrics() {
    this.expire();
    return { entries: this.entries.size, estimatedBytes: this.bytes, maxBytes: this.maxBytes,
      maxEntries: this.maxEntries, evictions: this.evictions, oversized: this.oversized };
  }

  private expire(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [key, entry] of this.entries) {
      if (entry.at > cutoff) break;
      this.delete(key);
      this.evictions += 1;
    }
  }
}
