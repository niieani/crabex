import { useQuery } from "@tanstack/react-query";

import { getProxyConfig } from "../../lib/api.ts";
import type { EntranceSwitches } from "../../lib/types.ts";

const SWITCHES: Array<{ name: keyof EntranceSwitches; label: string; description: string }> = [
  {
    name: "capture",
    label: "Capture",
    description:
      "Store requests and responses on this machine for the Captures page. Token and request counts continue when this is off.",
  },
  { name: "transform", label: "Transform", description: "Run your transformations." },
  {
    name: "routes",
    label: "Routes",
    description:
      "Use model routes and list routed models. When this is off, every request goes to ChatGPT.",
  },
];

/** The Capture, Transform and Routes switches of one entrance. */
export function EntranceSwitchList({
  entrance,
  value,
  pending,
  onChange,
}: {
  entrance: string;
  value: EntranceSwitches;
  pending: boolean;
  onChange: (update: Partial<EntranceSwitches>) => void;
}) {
  return (
    <ul className="space-y-3">
      {SWITCHES.map(({ name, label, description }) => (
        <li key={name} className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-xs font-semibold">{label}</h3>
            <p className="mt-1 text-xs leading-5 text-muted">{description}</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-label={`${label} for ${entrance}`}
            aria-checked={value[name]}
            disabled={pending}
            onClick={() => onChange({ [name]: !value[name] })}
            className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold disabled:opacity-50 ${value[name] ? "bg-accent-dim text-accent" : "bg-canvas text-muted"}`}
          >
            {value[name] ? "On" : "Off"}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The entrances a switch is off for. */
export function useSwitchedOff(name: keyof EntranceSwitches) {
  // The app shell keeps this query fresh.
  const { data } = useQuery({ queryKey: ["proxy-config"], queryFn: () => getProxyConfig() });
  const local = data?.localhost?.[name] === false;
  const sharedLogin = data?.shared_login?.[name] === false;
  return { local, sharedLogin };
}

export function entranceNames(off: { local: boolean; sharedLogin: boolean }): string {
  return [off.local ? "localhost" : "", off.sharedLogin ? "Shared Login" : ""]
    .filter(Boolean)
    .join(" and ");
}

/** Says that a page's rules are not in use for an entrance. */
export function SwitchOffNotice({
  name,
  children,
}: {
  name: "transform" | "routes";
  children: string;
}) {
  const names = entranceNames(useSwitchedOff(name));
  if (names === "") return null;
  const label = name === "transform" ? "Transform" : "Routes";
  return (
    <p role="status" className="mb-4 rounded-md bg-warning/10 px-3 py-2 text-xs text-warning">
      {label} is off for {names}. {children} Turn it on under Connection.
    </p>
  );
}
