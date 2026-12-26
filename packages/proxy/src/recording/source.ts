/**
 * Where a request came from: this machine, or the holder of a Shared Login Client Key.
 *
 * A key's name is unique among active keys, and names the machine using it, so recorded data is
 * grouped by name: a key revoked and reissued under the same name continues the same series. Its
 * id is new each time it is issued, so state that lets a session continue is separated by id.
 */
export type RequestSource = { kind: "local" } | { kind: "client-key"; id: string; name: string };

export const LOCAL_SOURCE: RequestSource = { kind: "local" };

/** Targets every Client Key. No source has this key. */
export const SHARED_LOGIN_TARGET = "shared-login";

/** Groups recorded data. Data without a source predates Shared Login recording, so it is local. */
export function sourceKey(source: RequestSource | undefined): string {
  return source?.kind === "client-key" ? `client-key:${source.name}` : "local";
}

/**
 * Whether a list of targets includes a source. A target is a source key, or `shared-login` for
 * every Client Key. A key is targeted by name, so a key reissued under its old name stays targeted.
 */
export function targetsSource(
  targets: readonly string[],
  source: RequestSource | undefined,
): boolean {
  return (
    targets.includes(sourceKey(source)) ||
    (source?.kind === "client-key" && targets.includes(SHARED_LOGIN_TARGET))
  );
}

/** Whether a target could ever match, whichever keys exist now. */
export function isSourceTarget(value: unknown): value is string {
  return (
    value === "local" ||
    value === SHARED_LOGIN_TARGET ||
    (typeof value === "string" && /^client-key:./.test(value))
  );
}
