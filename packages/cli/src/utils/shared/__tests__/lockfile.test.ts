import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getLockfilePath, loadLockfile, saveLockfile } from "../lockfile.js";

describe("lockfile library section", () => {
  let wrapsDir: string;

  beforeEach(async () => {
    wrapsDir = await mkdtemp(join(tmpdir(), "lockfile-"));
    await mkdir(join(wrapsDir, ".wraps"), { recursive: true });
  });

  afterEach(async () => {
    await rm(wrapsDir, { recursive: true, force: true });
  });

  it("loads a lockfile written before the section existed", async () => {
    const entry = {
      localHash: "a",
      sesTemplateName: "welcome",
      lastPushed: "2026-12-01T00:00:00.000Z",
    };
    await writeFile(
      getLockfilePath(wrapsDir),
      JSON.stringify({
        version: "1.0.0",
        org: "acme",
        lastSync: "",
        templates: { welcome: entry },
      })
    );

    const lockfile = await loadLockfile(wrapsDir);

    expect(lockfile.templates).toEqual({ welcome: entry });
    expect(lockfile.org).toBe("acme");
    expect(lockfile.library).toEqual({});
  });

  it("gives a new project and an unreadable lockfile an empty section", async () => {
    expect((await loadLockfile(wrapsDir)).library).toEqual({});
    await writeFile(getLockfilePath(wrapsDir), "{ not json");
    expect((await loadLockfile(wrapsDir)).library).toEqual({});
  });

  it("keeps library entries across a save and load", async () => {
    const lockfile = await loadLockfile(wrapsDir);
    lockfile.library["components/footer.tsx"] = {
      remoteHash: "h",
      localHash: "h",
    };
    await saveLockfile(wrapsDir, lockfile);

    expect((await loadLockfile(wrapsDir)).library).toEqual({
      "components/footer.tsx": { remoteHash: "h", localHash: "h" },
    });
  });
});
