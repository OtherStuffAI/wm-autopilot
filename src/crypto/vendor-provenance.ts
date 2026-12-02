import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface VendoredCryptoFileRecord {
  path: string;
  source_path: string;
  sha256: string;
}

export interface VendoredCryptoProvenance {
  contract: string;
  source_repo: string;
  source_commit: string;
  files: VendoredCryptoFileRecord[];
}

export interface VendorCheckEntry {
  path: string;
  expectedSha256: string;
  actualSha256: string;
  matches: boolean;
}

export interface VendorCheckResult {
  ok: boolean;
  sourceRepo: string;
  sourceCommit: string;
  entries: VendorCheckEntry[];
}

export function verifyVendoredE1Core(repoRoot = resolve(import.meta.dir, "../..")): VendorCheckResult {
  const manifestPath = resolve(repoRoot, "src/crypto/vendor-provenance.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as VendoredCryptoProvenance;
  if (!manifest.source_commit || !/^[0-9a-f]{40}$/.test(manifest.source_commit)) {
    throw new Error("vendor-provenance.json must record a full 40-char git commit SHA");
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("vendor-provenance.json must list vendored files");
  }
  const entries: VendorCheckEntry[] = manifest.files.map((file) => {
    const absPath = resolve(repoRoot, file.path);
    const bytes = readFileSync(absPath);
    const actualSha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      path: file.path,
      expectedSha256: file.sha256,
      actualSha256,
      matches: actualSha256 === file.sha256,
    };
  });
  return {
    ok: entries.every((entry) => entry.matches),
    sourceRepo: manifest.source_repo,
    sourceCommit: manifest.source_commit,
    entries,
  };
}
