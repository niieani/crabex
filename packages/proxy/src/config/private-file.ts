import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const OWNER_ONLY = 0o600;

/** Atomically replaces a file; it and its temporary file are owner-only from creation. */
export async function writePrivateFile(filePath: string, body: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, body, { mode: OWNER_ONLY, flag: "wx" });
    await rename(temporary, filePath);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Tightens a file left by a version that wrote it with default permissions. */
export async function restrictToOwner(filePath: string): Promise<void> {
  try {
    await chmod(filePath, OWNER_ONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    // Startup continues, but the user must know that others may read the file.
    console.warn(
      `Could not restrict ${filePath} to its owner: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
