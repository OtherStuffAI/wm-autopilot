import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface TopicsConfig {
  workspaceId: string;
  ownerNpub: string;
  agentNpub: string;
  assignmentEpoch: number;
  channelId: string;
}

export class TopicsRefusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Owner-only directory under the user's data dir; override for tests with AMBULANDO_TOPICS_DIR. */
export function topicsDataDir(env: Record<string, string | undefined> = process.env): string {
  const base = env.AMBULANDO_TOPICS_DIR?.trim()
    || path.join(env.XDG_DATA_HOME?.trim() || path.join(homedir(), ".local", "share"), "ambulando", "topics");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);
  return base;
}

const configPath = (dir: string) => path.join(dir, "config.json");

export function cohortId(ownerNpub: string, agentNpub: string, epoch: number): string {
  return `owner:${ownerNpub}:agent:${agentNpub}:epoch:${epoch}`;
}

export function loadTopicsConfig(dir: string): TopicsConfig {
  const file = configPath(dir);
  if (!existsSync(file)) {
    throw new TopicsRefusal("not_configured", "Topic index is not configured. An owner or assigned Chief of Staff runs `ambulando topics init --owner <npub> --agent <npub> --epoch <n> --channel <cohort-channel-id>` in the owner's workspace.");
  }
  const value = JSON.parse(readFileSync(file, "utf8")) as Partial<TopicsConfig>;
  if (!value.workspaceId || !value.ownerNpub || !value.agentNpub || !value.channelId || !Number.isSafeInteger(value.assignmentEpoch)) {
    throw new TopicsRefusal("config_invalid", "Topic index configuration is incomplete; re-run `ambulando topics init`.");
  }
  return value as TopicsConfig;
}

export function saveTopicsConfig(dir: string, config: TopicsConfig): void {
  const file = configPath(dir);
  writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** The local copy is keyed by workspace + identity + backend + cohort channel, so another identity never reads it. */
export function storePathFor(dir: string, input: { workspaceId: string; viewerNpub: string; origin: string; channelId: string }): string {
  const key = createHash("sha256").update(JSON.stringify([input.workspaceId, input.viewerNpub, input.origin.replace(/\/+$/, ""), input.channelId])).digest("hex").slice(0, 24);
  return path.join(dir, `index-${key}.sqlite`);
}

/** Removes the database and its WAL/SHM side files (access loss, re-keying). */
export function clearStoreFiles(dbPath: string): number {
  let removed = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(dbPath + suffix)) { rmSync(dbPath + suffix, { force: true }); removed++; }
  }
  return removed;
}
