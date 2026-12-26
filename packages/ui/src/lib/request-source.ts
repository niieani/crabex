import type { RequestSource } from "./types.ts";

export function sourceLabel(source: RequestSource): string {
  return source.kind === "local" ? "Local" : `Client Key ${source.name}`;
}
