import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Minimal .env loader (no dependency). Looks in the current directory, then the package root.
 * Existing environment variables win, so `set X=...` still overrides the file.
 */
export function loadEnv(files: string[] = defaultEnvFiles()): string | null {
  for (const file of files) {
    if (!existsSync(file)) continue;
    for (const [k, v] of Object.entries(parseEnv(readFileSync(file, "utf8")))) {
      if (process.env[k] === undefined || process.env[k] === "") process.env[k] = v;
    }
    return file;
  }
  return null;
}

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2]!;
    const q = value[0];
    if ((q === '"' || q === "'") && value.lastIndexOf(q) > 0) {
      value = value.slice(1, value.lastIndexOf(q));
      if (q === '"') value = value.replace(/\\n/g, "\n");
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out[m[1]!] = value;
  }
  return out;
}

function defaultEnvFiles() {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return [path.resolve(process.cwd(), ".env"), path.join(pkgRoot, ".env")];
}
