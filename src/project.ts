/**
 * Project bridge file (.bridge.json) — per-repo role declarations so
 * `session-bridge up` can launch sessions without env-var typing.
 *
 *   {
 *     "project": "shop",
 *     "roles": {
 *       "backend":  { "cwd": ".", "model": "sonnet" },
 *       "frontend": { "cwd": "../shop-web" }
 *     }
 *   }
 *
 * `cwd` is resolved relative to the .bridge.json location; a role without
 * `cwd` runs in that directory itself. Discovery walks up from the current
 * directory like git does, so `up` works from anywhere inside the repo.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface BridgeFileRole {
  cwd?: string;
  model?: string;
  permissionMode?: string;
}

export interface BridgeFile {
  project: string;
  roles: Record<string, BridgeFileRole>;
  /** Directory containing the .bridge.json (base for relative cwds). */
  dir: string;
}

/** Nearest .bridge.json at or above `from` (default: cwd), or null. */
export function findBridgeFile(from?: string): string | null {
  let dir = resolve(from || process.cwd());
  for (;;) {
    const p = join(dir, ".bridge.json");
    if (existsSync(p)) return p;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Load and normalize the nearest .bridge.json. Null on malformed/absent. */
export function loadBridgeFile(from?: string): BridgeFile | null {
  const p = findBridgeFile(from);
  if (!p) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    if (typeof raw?.project !== "string" || !raw.project) return null;
    const dir = dirname(p);
    const roles: Record<string, BridgeFileRole> = {};
    for (const [name, rc] of Object.entries(raw.roles ?? {})) {
      const r = (rc ?? {}) as BridgeFileRole;
      roles[name] = {
        ...r,
        cwd: r.cwd ? (isAbsolute(r.cwd) ? r.cwd : resolve(dir, r.cwd)) : dir,
      };
    }
    return { project: raw.project, roles, dir };
  } catch {
    return null;
  }
}
