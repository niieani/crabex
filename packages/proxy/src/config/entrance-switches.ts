import type { RequestSource } from "../recording/source.ts";
import type { ProxyConfig } from "./proxy-config-store.ts";

/**
 * What Crabex does with the traffic of one entrance: localhost or Shared Login. With all three
 * off, the entrance is a plain relay.
 */
export interface EntranceSwitches {
  /** Writes request and response contents to disk. Token and request counts continue without it. */
  capture: boolean;
  /** Runs user-defined transformations. */
  transform: boolean;
  /** Uses and lists model routes, with the model adjustments and pins saved beside them. */
  routes: boolean;
}

export const SWITCHES_ON: Readonly<EntranceSwitches> = {
  capture: true,
  transform: true,
  routes: true,
};

const SWITCH_NAMES = Object.keys(SWITCHES_ON) as (keyof EntranceSwitches)[];

/** Reads the switches among `value`'s fields; the ones left out are undefined. */
export function parseSwitches(
  value: Record<string, unknown>,
  label: string,
): Partial<EntranceSwitches> {
  const switches: Partial<EntranceSwitches> = {};
  for (const name of SWITCH_NAMES) {
    const enabled = value[name];
    if (enabled === undefined) continue;
    if (typeof enabled !== "boolean") throw new Error(`${label}${name} must be boolean`);
    switches[name] = enabled;
  }
  return switches;
}

/** The switches of the entrance a request came through. Without a proxy config, all are on. */
export function switchesFor(
  config: ProxyConfig | undefined,
  source: RequestSource,
): Readonly<EntranceSwitches> {
  if (config === undefined) return SWITCHES_ON;
  return source.kind === "local" ? config.localhost : config.shared_login;
}
