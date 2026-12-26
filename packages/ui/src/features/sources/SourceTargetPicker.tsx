import { useState } from "react";

import {
  clientKeyTarget,
  SHARED_LOGIN_TARGET,
  targetedKey,
  targetLabel,
} from "../../lib/request-source.ts";
import { useClientKeyNames } from "./use-client-keys.ts";

type Mode = "all" | "local" | "shared-login" | "specific";

function modeOf(sources: readonly string[] | undefined): Mode {
  if (sources === undefined) return "all";
  if (sources.length === 1 && sources[0] === "local") return "local";
  if (sources.length === 1 && sources[0] === SHARED_LOGIN_TARGET) return "shared-login";
  return "specific";
}

/**
 * Edits a transformation's `scope.sources`; undefined is all traffic. An empty list means specific
 * sources with none chosen yet, which reaches nothing.
 */
export function SourceTargetPicker({
  value,
  onChange,
}: {
  value: string[] | undefined;
  onChange: (value: string[] | undefined) => void;
}) {
  // Choosing only Local under "Specific sources" must not switch the mode away.
  const [mode, setMode] = useState<Mode>(modeOf(value));
  // A key unticked here, such as a revoked one, stays offered until the form closes.
  const [initial] = useState(value ?? []);
  const active = useClientKeyNames();
  const options = [
    ...new Set(["local", ...(active ?? []).map(clientKeyTarget), ...initial, ...(value ?? [])]),
  ];

  function choose(next: Mode) {
    setMode(next);
    onChange(next === "all" ? undefined : next === "specific" ? [] : [next]);
  }

  return (
    <div className="space-y-2">
      <select
        aria-label="Source"
        className="input"
        value={mode}
        onChange={(event) => choose(event.target.value as Mode)}
      >
        <option value="all">All traffic</option>
        <option value="local">Local only</option>
        <option value="shared-login">All Shared Login</option>
        <option value="specific">Specific sources</option>
      </select>
      {mode === "specific" ? (
        <fieldset className="space-y-1.5 rounded-md border border-line p-2.5">
          <legend className="sr-only">Specific sources</legend>
          {options.map((target) => (
            <label key={target} className="flex items-center gap-2 text-xs text-content">
              <input
                type="checkbox"
                checked={value?.includes(target) ?? false}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...(value ?? []), target]
                      : (value ?? []).filter((item) => item !== target),
                  )
                }
              />
              <SourceTargetName target={target} active={active} />
            </label>
          ))}
          {value?.length === 0 ? (
            <p className="text-[10px] text-warning">Choose at least one source.</p>
          ) : null}
        </fieldset>
      ) : null}
    </div>
  );
}

export function SourceTargetName({
  target,
  active,
}: {
  target: string;
  active: readonly string[] | undefined;
}) {
  const name = targetedKey(target);
  const revoked = name !== undefined && active !== undefined && !active.includes(name);
  return (
    <span>
      {targetLabel(target)}
      {revoked ? <span className="text-warning"> (no active key)</span> : null}
    </span>
  );
}
