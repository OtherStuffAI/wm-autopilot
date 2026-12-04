import { createHash } from "node:crypto";
/** Java UUID.nameUUIDFromBytes: MD5, RFC4122 version3 bits, UTF-8 input. */
export function nameUuid(text: string): string {
  const bytes = createHash("md5").update(text).digest();
  bytes[6] = (bytes[6]! & 15) | 48;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
