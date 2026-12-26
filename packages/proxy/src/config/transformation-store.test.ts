import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vite-plus/test";

import type { TransformationSet } from "../context/transformation.ts";
import { openTransformationStore, parseTransformationSet } from "./transformation-store.ts";

describe("transformation store", () => {
  it("starts empty and atomically persists a versioned set", async () => {
    const directory = await mkdtemp(join(tmpdir(), "act-rules-"));
    const path = join(directory, "rules.json");
    const store = await openTransformationStore(path);
    const set: TransformationSet = {
      version: 1,
      transformations: [
        {
          id: "smoke",
          name: "Smoke rewrite",
          enabled: true,
          scope: {},
          target: { field: "message_text" },
          operation: { type: "replace", find: "hello", replacement: "transformed" },
        },
      ],
    };

    expect(store.get()).toEqual({ version: 1, transformations: [] });
    await store.replace(set);

    expect(store.get()).toEqual(set);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(set);
    expect((await openTransformationStore(path)).get()).toEqual(set);
  });

  it("accepts source targets, also of keys that no longer exist, and rejects unknown ones", () => {
    const set = (sources: unknown) => ({
      version: 1,
      transformations: [
        {
          id: "targeted",
          name: "Targeted",
          enabled: true,
          scope: { sources },
          target: { field: "message_text" },
          operation: { type: "delete_part" },
        },
      ],
    });
    const targets = ["local", "shared-login", "client-key:revoked"];
    expect(parseTransformationSet(set(targets))).toEqual(set(targets));
    for (const invalid of ["local", ["elsewhere"], ["client-key:"], [1]])
      expect(() => parseTransformationSet(set(invalid))).toThrow("scope.sources");
  });

  it("rejects malformed persisted configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "act-rules-"));
    const path = join(directory, "rules.json");
    await Bun.write(path, '{"version":2,"transformations":[]}');

    await expect(openTransformationStore(path)).rejects.toThrow("unsupported transformation set");
  });

  it("rejects malformed structured JSON paths", () => {
    expect(() =>
      parseTransformationSet({
        version: 1,
        transformations: [
          {
            id: "invalid-path",
            name: "Invalid path",
            enabled: true,
            scope: {},
            target: { field: "json_value", jsonPath: ["parameters", -1] },
            operation: { type: "delete_part" },
          },
        ],
      }),
    ).toThrow("JSON value target requires a non-empty path");
  });
});
