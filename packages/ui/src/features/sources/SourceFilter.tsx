import {
  clientKeyTarget,
  SHARED_LOGIN_TARGET,
  sourceKey,
  targetedKey,
  targetLabel,
  targetsSource,
} from "../../lib/request-source.ts";
import type { RequestSource } from "../../lib/types.ts";
import { useClientKeyNames } from "./use-client-keys.ts";

export const ALL_SOURCES = "all";

export function passesFilter(filter: string, source: RequestSource): boolean {
  return filter === ALL_SOURCES || targetsSource([filter], source);
}

/** Offers active keys, and revoked ones that still have data in `seen`. */
export function SourceFilter({
  value,
  onChange,
  seen,
}: {
  value: string;
  onChange: (value: string) => void;
  seen: readonly RequestSource[];
}) {
  const active = useClientKeyNames() ?? [];
  const keys = new Set(
    [...active.map(clientKeyTarget), ...seen.map(sourceKey), value]
      .filter((target) => targetedKey(target) !== undefined)
      .sort(),
  );
  return (
    <select
      aria-label="Filter source"
      className="filter-select"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value={ALL_SOURCES}>All sources</option>
      {["local", SHARED_LOGIN_TARGET, ...keys].map((target) => (
        <option key={target} value={target}>
          {targetLabel(target)}
        </option>
      ))}
    </select>
  );
}
