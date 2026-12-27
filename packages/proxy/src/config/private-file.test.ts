import { chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { restrictToOwner, writePrivateFile } from "./private-file.ts";

describe("private files", () => {
  it("replaces a looser file with an owner-only one", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crabex-private-"));
    const path = join(directory, "cache.json");
    await writeFile(path, "old");
    await chmod(path, 0o644);

    await writePrivateFile(path, "new");

    expect(await readFile(path, "utf8")).toBe("new");
    expect(await modeOf(path)).toBe(0o600);
    expect(await readdir(directory)).toEqual(["cache.json"]);
  });

  it("keeps the temporary file owner-only while it is being written", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crabex-private-"));
    const modes = new Set<number>();
    let writing = true;
    // Large enough that the temporary file is seen many times before the rename.
    const write = writePrivateFile(join(directory, "cache.json"), "x".repeat(64 << 20)).finally(
      () => {
        writing = false;
      },
    );
    while (writing) {
      for (const name of readdirSync(directory).filter((item) => item.endsWith(".tmp"))) {
        const mode = statSync(join(directory, name), { throwIfNoEntry: false })?.mode;
        if (mode !== undefined) modes.add(mode & 0o777);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    await write;
    expect([...modes]).toEqual([0o600]);
  });

  it("removes the temporary file when the replacement fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crabex-private-"));
    const path = join(directory, "cache.json");
    await mkdir(path);
    await expect(writePrivateFile(path, "new")).rejects.toThrow();
    expect(await readdir(directory)).toEqual(["cache.json"]);
  });

  it("ignores a missing file when tightening", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crabex-private-"));
    await restrictToOwner(join(directory, "missing.json"));
    expect(await readdir(directory)).toEqual([]);
  });
});

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}
