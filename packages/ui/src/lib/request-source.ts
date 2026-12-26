import type { RequestSource } from "./types.ts";

/** Targets every Client Key; the other targets are source keys. Mirrors the proxy's source.ts. */
export const SHARED_LOGIN_TARGET = "shared-login";
const CLIENT_KEY_PREFIX = "client-key:";

/** Groups recorded data: a key reissued under its old name continues the same series. */
export function sourceKey(source: RequestSource): string {
  return source.kind === "local" ? "local" : clientKeyTarget(source.name);
}

export function clientKeyTarget(name: string): string {
  return `${CLIENT_KEY_PREFIX}${name}`;
}

/** The Client Key a target names, if it names one. */
export function targetedKey(target: string): string | undefined {
  return target.startsWith(CLIENT_KEY_PREFIX) ? target.slice(CLIENT_KEY_PREFIX.length) : undefined;
}

export function targetsSource(targets: readonly string[], source: RequestSource): boolean {
  return (
    targets.includes(sourceKey(source)) ||
    (source.kind === "client-key" && targets.includes(SHARED_LOGIN_TARGET))
  );
}

export function targetLabel(target: string): string {
  if (target === "local") return "Local";
  if (target === SHARED_LOGIN_TARGET) return "All Shared Login";
  const name = targetedKey(target);
  return name === undefined ? target : `Client Key ${name}`;
}

export function sourceLabel(source: RequestSource): string {
  return targetLabel(sourceKey(source));
}
