/** A ChatGPT App that Shared Login clients may use. */
export interface ApprovedApp {
  /** The connector id ChatGPT gives the App, such as `connector_openai_audiogen`. */
  id: string;
  /** Exact tool names to allow; every tool of the App when omitted. */
  tools?: string[];
}

const APP_ID = /^[a-zA-Z0-9._-]+$/;

export function parseApprovedApps(value: unknown, label: string): ApprovedApp[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const seen = new Set<string>();
  return value.map((item: unknown, index) => {
    const name = `${label}[${index}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item))
      throw new Error(`${name} must be an object`);
    const { id, tools, ...rest } = item as Record<string, unknown>;
    // A misspelled `tools` must not silently approve every tool.
    const unknown = Object.keys(rest)[0];
    if (unknown !== undefined) throw new Error(`${name} has an unknown field "${unknown}"`);
    if (typeof id !== "string" || !APP_ID.test(id))
      throw new Error(`${name}.id must be a connector id ([a-zA-Z0-9._-]+)`);
    if (seen.has(id)) throw new Error(`${label} lists "${id}" twice`);
    seen.add(id);
    if (tools === undefined) return { id };
    if (
      !Array.isArray(tools) ||
      tools.length === 0 ||
      !tools.every((tool): tool is string => typeof tool === "string" && tool !== "")
    )
      throw new Error(`${name}.tools must list at least one tool name, or be left out`);
    return { id, tools: [...tools] };
  });
}
