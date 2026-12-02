import { createHash } from "node:crypto";

export const E1_RESERVED_NOSTR_KINDS = new Set<number>([9338, 9339, 9340]);

const RESERVED_NSTACK_OBJECT_KEYS = new Set<string>([
  "key_b64url",
  "key_entries",
  "nstack-key-bag",
  "nstack-keyring-state",
  "nstack-keyring-backup",
]);

function containsReservedNstackStructure(value: unknown, depth = 0): boolean {
  if (depth > 5 || value == null) return false;
  if (typeof value === "string") {
    const trimmed = value.trimStart().toLowerCase();
    if (trimmed.startsWith('["nstack-') || trimmed.startsWith("nstack-key-bag") || trimmed.startsWith("nstack-keyring-")) {
      return true;
    }
    if ((trimmed.startsWith("[") || trimmed.startsWith("{")) && depth < 3) {
      try {
        return containsReservedNstackStructure(JSON.parse(trimmed), depth + 1);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    if (typeof value[0] === "string" && value[0].toLowerCase().startsWith("nstack-")) {
      return true;
    }
    for (let i = 0; i < Math.min(value.length, 32); i++) {
      if (containsReservedNstackStructure(value[i], depth + 1)) return true;
    }
    return false;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const lowerKey = key.toLowerCase();
      if (RESERVED_NSTACK_OBJECT_KEYS.has(lowerKey) || lowerKey.startsWith("nstack-")) {
        return true;
      }
      if (containsReservedNstackStructure(entry, depth + 1)) return true;
    }
  }
  return false;
}

function hasReservedNstackMarker(content: string, tags: string[][]): boolean {
  const trimmed = content.trimStart().toLowerCase();
  if (trimmed.startsWith('["nstack-')) return true;
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      if (containsReservedNstackStructure(JSON.parse(content))) return true;
    } catch {
      // Malformed JSON still fails prefix check above if applicable.
    }
  }
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag.length === 0) continue;
    const name = String(tag[0] ?? "").toLowerCase();
    const val = String(tag[1] ?? "").toLowerCase();
    if (name.startsWith("nstack-")) return true;
    if (name === "protocol" && val.startsWith("nstack-")) return true;
  }
  return false;
}

export function reservedE1EventError(kind: number, content: string, tags: string[][]): string | null {
  if (E1_RESERVED_NOSTR_KINDS.has(kind)) {
    return `Workspace encryption kind ${kind} requires a dedicated typed broker operation`;
  }
  if (hasReservedNstackMarker(content, tags)) {
    return "Reserved nstack-* workspace encryption markers require a dedicated typed broker operation";
  }
  return null;
}

/** Reserved protocols retain their validators even when event kinds are broad (including allowAnyKind). */
export function reservedEventError(kind: number, content: string, tags: string[][]): string | null {
  if (kind === 445) return "Key custody transfer requires its dedicated protocol";
  if (kind === 24_242) return "Blossom authorization requires the dedicated broker operation";
  const e1Error = reservedE1EventError(kind, content, tags);
  if (e1Error) return e1Error;
  if (kind !== 33_358) return null;
  function value(name: string): string | null {
    const matches = tags.filter((tag) => tag[0] === name);
    return matches.length === 1 && matches[0]?.length === 2 ? matches[0][1]! : null;
  }
  // Baseline Flight Deck contract: thread_id is optional (channel-level instructions) but never repeated.
  if (value("protocol") !== "flightdeck_pg_message_instruction"
    || value("body_sha256") !== createHash("sha256").update(content).digest("hex")
    || !value("workspace_id")?.trim() || !value("channel_id")?.trim()
    || tags.filter((tag) => tag[0] === "thread_id").length > 1) {
    return "Flight Deck instruction requires exact content hash and protocol routing tags";
  }
  return null;
}

/**
 * Structure-aware guard blocking generic NIP-44 decrypt from returning any E1 workspace key bag,
 * keyring state/backup, or reserved `nstack-*` protocol payload (including whitespace or JSON
 * unicode-escape bypasses such as `["\u006estack-key-bag", ...]`) to model-visible callers (Opus F3).
 */
export function reservedNip44PlaintextError(plaintext: string): string | null {
  // Structural only: ordinary prose that merely mentions a reserved marker stays decryptable.
  const trimmed = plaintext.trimStart();
  if (trimmed.toLowerCase().startsWith('["nstack-')) {
    return "Reserved nstack-* encryption payload cannot be unwrapped through generic nip44_decrypt; use install_workspace_grant";
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{") || trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (containsReservedNstackStructure(parsed)) {
        return "Reserved nstack-* encryption payload cannot be unwrapped through generic nip44_decrypt; use install_workspace_grant";
      }
    } catch {
      // Non-JSON ordinary plaintext is allowed.
    }
  }
  return null;
}
