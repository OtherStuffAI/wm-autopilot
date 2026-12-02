import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aes256GcmOpen, aes256GcmSeal, randomBytes, randomUuidV4 } from "../crypto/workspace-e1.ts";
import type { E1StateBinding, E1StateProtector } from "../crypto/workspace-e1-keyring.ts";

/**
 * Durable storage for the keyring's native protected state (ENC-04 G3).
 *
 * The keyring produces and verifies the opaque blobs (`exportProtectedState`/`importProtectedState`,
 * including AAD binding, rollback and fork refusal). This module only supplies the app protector
 * (SDK AES-256-GCM under a 0600 instance key file outside model reach) and atomic 0600 files keyed
 * by bot principal and workspace. Same-UID processes can read the key file; see the pilot host gate.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export interface WorkspaceE1ProtectedStatePersistence {
  readonly protector: E1StateProtector;
  binding(botPubkeyHex: string): E1StateBinding;
  save(botPubkeyHex: string, workspaceUuid: string, blob: string): void;
  load(botPubkeyHex: string, workspaceUuid: string): string | null;
  list(): Array<{ botPubkeyHex: string; workspaceUuid: string }>;
}

function writeAtomic0600(path: string, data: string | Uint8Array): void {
  const temp = `${path}.${randomUuidV4()}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  renameSync(temp, path);
}

function loadOrCreateInstanceKey(path: string): Uint8Array {
  if (existsSync(path)) {
    const key = new Uint8Array(readFileSync(path));
    if (key.length !== 32) throw new Error("E1 protected-state key file is invalid");
    return key;
  }
  const key = randomBytes(32);
  writeAtomic0600(path, key);
  return key;
}

/** App protector over the SDK's AES-256-GCM; output is `nonce(12) || ciphertext+tag`. */
export function createInstanceKeyProtector(key: Uint8Array): E1StateProtector {
  if (key.length !== 32) throw new Error("E1 protected-state key must be 32 bytes");
  return {
    async protect(plaintext, aad) {
      const nonce = randomBytes(12);
      const sealed = await aes256GcmSeal(key, nonce, plaintext, aad);
      const out = new Uint8Array(12 + sealed.length);
      out.set(nonce, 0);
      out.set(sealed, 12);
      return out;
    },
    async unprotect(ciphertext, aad) {
      if (ciphertext.length <= 12) throw new Error("protected state ciphertext is truncated");
      return await aes256GcmOpen(key, ciphertext.subarray(0, 12), ciphertext.subarray(12), aad);
    },
  };
}

export function createFileProtectedStatePersistence(directory: string): WorkspaceE1ProtectedStatePersistence {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const protector = createInstanceKeyProtector(loadOrCreateInstanceKey(join(directory, "instance.key")));
  const deviceIdPath = join(directory, "device-id");
  if (!existsSync(deviceIdPath)) writeAtomic0600(deviceIdPath, randomUuidV4());
  const deviceId = readFileSync(deviceIdPath, "utf8").trim();
  if (!UUID.test(deviceId)) throw new Error("E1 protected-state device id is invalid");
  const pathFor = (botPubkeyHex: string, workspaceUuid: string) => {
    if (!HEX64.test(botPubkeyHex) || !UUID.test(workspaceUuid)) throw new Error("Invalid protected-state key");
    return join(directory, `${botPubkeyHex}.${workspaceUuid}.e1state`);
  };
  return {
    protector,
    binding: (botPubkeyHex) => ({ principal_pubkey: botPubkeyHex, device_id: deviceId }),
    save: (botPubkeyHex, workspaceUuid, blob) => writeAtomic0600(pathFor(botPubkeyHex, workspaceUuid), blob),
    load: (botPubkeyHex, workspaceUuid) => {
      const path = pathFor(botPubkeyHex, workspaceUuid);
      return existsSync(path) ? readFileSync(path, "utf8") : null;
    },
    list: () => readdirSync(directory)
      .map((name) => /^([0-9a-f]{64})\.([0-9a-f-]{36})\.e1state$/.exec(name))
      .filter((match): match is RegExpExecArray => Boolean(match) && UUID.test(match![2]!))
      .map((match) => ({ botPubkeyHex: match[1]!, workspaceUuid: match[2]! })),
  };
}
