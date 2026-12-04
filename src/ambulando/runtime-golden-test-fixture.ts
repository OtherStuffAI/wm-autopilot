/** Public synthetic evidence only: callers omit keys, credentials, lease tokens and private fixture configuration. */
export async function writeRuntimeGolden(
  path: string,
  record: Record<string, unknown>,
): Promise<void> {
  await Bun.write(path, JSON.stringify(record, null, 2));
}
