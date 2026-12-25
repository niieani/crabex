/**
 * Where a request came from: this machine, or the holder of a Shared Login Client Key.
 *
 * A key's name is unique among active keys, and names the machine using it, so recorded data is
 * grouped by name: a key revoked and reissued under the same name continues the same series. Its
 * id is new each time it is issued, so state that lets a session continue is separated by id.
 */
export type RequestSource = { kind: "local" } | { kind: "client-key"; id: string; name: string };

export const LOCAL_SOURCE: RequestSource = { kind: "local" };

/** Groups recorded data. Data without a source predates Shared Login recording, so it is local. */
export function sourceKey(source: RequestSource | undefined): string {
  return source?.kind === "client-key" ? `client-key:${source.name}` : "local";
}
