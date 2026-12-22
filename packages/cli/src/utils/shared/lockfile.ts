import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type LockfileTemplateEntry = {
  id?: string;
  localHash: string;
  remoteHash?: string;
  /**
   * The server's `updatedAt` at the last push or pull. Sent as `ifUpdatedAt`,
   * with `remoteHash` as `ifMatch`.
   */
  updatedAt?: string;
  sesTemplateName: string;
  lastPushed: string;
};

export type LockfileWorkflowEntry = {
  id?: string;
  localHash: string;
  remoteHash?: string;
  lastPushed: string;
};

/** A library file (a module templates import), keyed by its path under `wraps/`. */
export type LockfileLibraryEntry = {
  /** Source hash the server held at the last push or pull. Sent as `ifMatch`. */
  remoteHash: string;
  /** Source hash of the local file at that moment. */
  localHash: string;
};

export type Lockfile = {
  version: string;
  org?: string;
  lastSync: string;
  templates: Record<string, LockfileTemplateEntry>;
  workflows: Record<string, LockfileWorkflowEntry>;
  library: Record<string, LockfileLibraryEntry>;
};

export function getLockfilePath(wrapsDir: string): string {
  return join(wrapsDir, ".wraps", "lockfile.json");
}

function emptyLockfile(): Lockfile {
  return {
    version: "1.0.0",
    lastSync: "",
    templates: {},
    workflows: {},
    library: {},
  };
}

export async function loadLockfile(wrapsDir: string): Promise<Lockfile> {
  const path = getLockfilePath(wrapsDir);
  if (!existsSync(path)) {
    return emptyLockfile();
  }
  try {
    const content = await readFile(path, "utf-8");
    const parsed = JSON.parse(content) as Lockfile;
    if (!parsed.templates) {
      parsed.templates = {};
    }
    if (!parsed.workflows) {
      parsed.workflows = {};
    }
    if (!parsed.library) {
      parsed.library = {};
    }
    return parsed;
    // baseline:allow-next-line no-swallowed-errors — corrupted lockfile returns fresh default
  } catch {
    return emptyLockfile();
  }
}

export async function saveLockfile(
  wrapsDir: string,
  lockfile: Lockfile
): Promise<void> {
  const path = getLockfilePath(wrapsDir);
  const dir = join(path, "..");
  await mkdir(dir, { recursive: true });
  await writeFile(path, JSON.stringify(lockfile, null, 2), "utf-8");
}
