import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";

export const BUNDLE_SECTIONS = ["config_toml", "requirements_toml"] as const;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Fragments arrive highest precedence first. Never mutate either input. */
export function mergeConfigBundles(upstream: unknown, local: unknown): unknown {
  const base = record(upstream);
  const additions = record(local);
  const merged = structuredClone(base);
  for (const key of BUNDLE_SECTIONS) {
    const localSection = record(additions[key]);
    const localFragments = Array.isArray(localSection.enterprise_managed)
      ? localSection.enterprise_managed
      : [];
    if (localFragments.length === 0) continue;
    const section = record(base[key]);
    const upstreamFragments = Array.isArray(section.enterprise_managed)
      ? section.enterprise_managed
      : [];
    const ids = new Set(localFragments.map((fragment) => record(fragment).id));
    merged[key] = structuredClone({
      ...section,
      enterprise_managed: [
        ...localFragments,
        ...upstreamFragments.filter((fragment) => !ids.has(record(fragment).id)),
      ],
    });
  }
  return merged;
}

/** Remove just the named fragment's Codex Fast restriction, preserving the original TOML. */
export function allowRoutingOnlyFastMode(bundle: unknown, fragmentId?: string): unknown {
  if (fragmentId === undefined) return bundle;
  const base = record(bundle);
  const section = record(base.requirements_toml);
  const fragments = section.enterprise_managed;
  if (!Array.isArray(fragments)) return bundle;
  const index = fragments.findIndex((fragment) => record(fragment).id === fragmentId);
  if (index < 0) return bundle;
  const fragment = record(fragments[index]);
  if (typeof fragment.contents !== "string") return bundle;
  const contents = fragment.contents.replace(
    /^[ \t]*(?:fast_mode|"fast_mode"|'fast_mode')[ \t]*=[ \t]*false[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/m,
    "",
  );
  if (contents === fragment.contents) return bundle;
  try {
    const expected = parseToml(fragment.contents);
    const features = record(expected.features);
    if (features.fast_mode !== false) return bundle;
    delete features.fast_mode;
    if (!isDeepStrictEqual(parseToml(contents), expected)) return bundle;
  } catch {
    return bundle;
  }
  return {
    ...base,
    requirements_toml: {
      ...section,
      enterprise_managed: fragments.with(index, { ...fragment, contents }),
    },
  };
}
