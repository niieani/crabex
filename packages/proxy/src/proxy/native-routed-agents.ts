import { createHash } from "node:crypto";
import { PersistentLruCache } from "../config/persistent-lru-cache.ts";
import { parseSseEvents, wrappedErrorEvent } from "./responses-bridge.ts";

type JsonObject = Record<string, unknown>;
type PendingSpawn = { taskName: string; model: string };
export type RoutedAgentModel = { slug: string; guidance?: string };
type AgentScope = {
  pending: Record<string, PendingSpawn>;
  targets: Record<string, string>;
  root?: string;
  path?: string;
  model?: string;
  family?: string;
};

const NAMES = new Set(["spawn_agent", "send_message", "followup_task"]);
const TTL_MS = 30 * 60_000;
const MAX_ENTRIES = 512;
const MAX_BYTES = 2 * 1024 * 1024;
const record = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export class RoutedAgentsError extends Error {}

function agentScope(value: unknown): value is AgentScope {
  if (!record(value) || !record(value.pending) || !record(value.targets)) return false;
  return (
    (value.root === undefined || typeof value.root === "string") &&
    (value.path === undefined || typeof value.path === "string") &&
    (value.model === undefined || typeof value.model === "string") &&
    (value.family === undefined || typeof value.family === "string") &&
    Object.values(value.pending).every(
      (item) => record(item) && typeof item.taskName === "string" && typeof item.model === "string",
    ) &&
    Object.values(value.targets).every((item) => typeof item === "string")
  );
}

/** Parent-thread child targets; the persistent cache hashes account/thread scope keys. */
export class RoutedAgentRegistry {
  private readonly entries: PersistentLruCache<AgentScope>;

  constructor(entries = new PersistentLruCache<AgentScope>(cacheOptions())) {
    this.entries = entries;
  }

  static async open(path: string): Promise<RoutedAgentRegistry> {
    return new RoutedAgentRegistry(await PersistentLruCache.open(path, cacheOptions()));
  }

  sourceFamily(headers: Headers, payload: JsonObject): string | undefined {
    const parent = agentId(headers, payload, "x-codex-parent-thread-id");
    const thread = agentId(headers, payload, "thread-id", "thread_id");
    const own = agentThreadKey(headers, thread);
    const ownFamily = own === undefined ? undefined : this.entries.get(own)?.family;
    if (ownFamily && !hasForkTask(payload.input)) return ownFamily;
    const parentKey = agentThreadKey(headers, parent);
    return (parentKey === undefined ? undefined : this.entries.get(parentKey)?.family) ?? ownFamily;
  }

  /** Link a Codex thread to its tree using the parent-thread header and readable agent path. */
  observeAgent(
    headers: Headers,
    model: string,
    payload: JsonObject,
    family?: string,
  ): string | undefined {
    const thread = agentId(headers, payload, "thread-id", "thread_id");
    const threadKey = agentThreadKey(headers, thread);
    if (threadKey === undefined) return undefined;
    const parentId = agentId(headers, payload, "x-codex-parent-thread-id");
    const parentKey = agentThreadKey(headers, parentId);
    const parent = parentKey ? this.entries.get(parentKey) : undefined;
    const existing: AgentScope = this.entries.get(threadKey) ?? { pending: {}, targets: {} };
    const root = existing.root ?? parent?.root ?? parentKey ?? threadKey;
    const path = agentPath(payload.input) ?? existing.path ?? (parentKey ? undefined : "/root");
    existing.root = root;
    existing.model = model;
    if (family) existing.family = family;
    if (path) existing.path = path;
    this.entries.set(threadKey, existing);
    if (path) {
      const tree: AgentScope = this.entries.get(root) ?? { pending: {}, targets: {} };
      tree.targets[path] = model;
      trim(tree.targets);
      this.entries.set(root, tree);
    }
    return root;
  }

  callerPath(headers: Headers, payload: JsonObject): string | undefined {
    const thread = agentId(headers, payload, "thread-id", "thread_id");
    const threadKey = agentThreadKey(headers, thread);
    return threadKey === undefined ? undefined : this.entries.get(threadKey)?.path;
  }

  rememberSpawn(scope: string, callId: string, taskName: string, model: string): void {
    const value = this.entries.get(scope) ?? { pending: {}, targets: {} };
    value.pending[callId] = { taskName, model };
    trim(value.pending);
    this.entries.set(scope, value);
  }

  observeSpawnOutput(scope: string, callId: string, output: unknown): void {
    const value = this.entries.get(scope);
    const pending = value?.pending[callId];
    if (value === undefined || pending === undefined) return;
    const parsed = parseOutput(output);
    if (!record(parsed) || typeof parsed.task_name !== "string" || !parsed.task_name) return;
    value.targets[parsed.task_name] = pending.model;
    delete value.pending[callId];
    trim(value.targets);
    this.entries.set(scope, value);
  }

  targetModel(scope: string, target: string, callerPath?: string): string | undefined {
    const resolved = target.startsWith("/") ? target : resolveRelativeTarget(callerPath, target);
    const value = this.entries.get(scope);
    return value?.targets[resolved];
  }

  routedTargets(scope: string, models: readonly string[]): string[] {
    const value = this.entries.get(scope);
    return value === undefined
      ? []
      : Object.entries(value.targets)
          .filter(([, model]) => models.includes(model))
          .map(([path]) => path)
          .sort()
          .slice(0, 16);
  }

  flush(): Promise<void> {
    return this.entries.flush();
  }
}

function resolveRelativeTarget(callerPath: string | undefined, target: string): string {
  if (callerPath === undefined)
    throw new RoutedAgentsError(
      `routed_agents cannot resolve relative target "${target}" without a caller path`,
    );
  if (target.split("/").some((segment) => !/^[a-z0-9_]+$/.test(segment) || segment === "root"))
    throw new RoutedAgentsError(`routed_agents target "${target}" is not a valid agent path`);
  return `${callerPath}/${target}`;
}

function agentId(
  headers: Headers,
  payload: JsonObject,
  headerName: string,
  metadataName = headerName,
): string | undefined {
  const header = headers.get(headerName)?.trim();
  if (header) return header;
  const metadata = record(payload.client_metadata)
    ? payload.client_metadata[metadataName]
    : undefined;
  return typeof metadata === "string" && metadata.trim() ? metadata.trim() : undefined;
}

function agentThreadKey(headers: Headers, thread: string | undefined): string | undefined {
  const account = headers.get("chatgpt-account-id")?.trim() || headers.get("authorization")?.trim();
  return thread && account
    ? createHash("sha256")
        .update(JSON.stringify([account, thread]))
        .digest("hex")
    : undefined;
}

function agentPath(input: unknown): string | undefined {
  if (!Array.isArray(input)) return undefined;
  return input.findLast(
    (item) => record(item) && item.type === "agent_message" && typeof item.recipient === "string",
  )?.recipient as string | undefined;
}

function hasForkTask(input: unknown): boolean {
  return (
    Array.isArray(input) &&
    input.some(
      (item) =>
        record(item) &&
        item.type === "agent_message" &&
        Array.isArray(item.content) &&
        item.content.some(
          (part) =>
            record(part) &&
            part.type === "input_text" &&
            typeof part.text === "string" &&
            part.text.startsWith("Message Type: NEW_TASK"),
        ),
    )
  );
}

function cacheOptions() {
  return {
    ttlMs: TTL_MS,
    maxEntries: MAX_ENTRIES,
    maxBytes: MAX_BYTES,
    isValue: agentScope,
  };
}

function trim(value: Record<string, unknown>): void {
  while (Object.keys(value).length > 128) delete value[Object.keys(value)[0]!];
}

function parseOutput(output: unknown): unknown {
  if (typeof output === "string") {
    try {
      return JSON.parse(output);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(output)) {
    const text = output.find(
      (part) => record(part) && part.type === "text" && typeof part.text === "string",
    );
    return record(text) ? parseOutput(text.text) : undefined;
  }
  return output;
}

function variantTools(
  tools: unknown[],
  models: string[],
  targets: string[],
  description: string,
  steering: string,
): JsonObject[] | undefined {
  if (
    tools.some((tool) => record(tool) && tool.type === "namespace" && tool.name === "routed_agents")
  )
    return undefined;
  const collaboration = tools.find(
    (tool) => record(tool) && tool.type === "namespace" && tool.name === "collaboration",
  );
  if (!record(collaboration) || !Array.isArray(collaboration.tools)) return undefined;
  const members = collaboration.tools.filter(
    (member) => record(member) && NAMES.has(String(member.name)),
  );
  if (members.length !== NAMES.size) return undefined;
  if (
    members.some(
      (member) =>
        !record(member) ||
        !record(member.parameters) ||
        !record(member.parameters.properties) ||
        !record(member.parameters.properties.message) ||
        member.parameters.properties.message.encrypted !== true,
    )
  )
    return undefined;
  const copies = structuredClone(members) as JsonObject[];
  for (const member of copies) {
    const parameters = member.parameters as JsonObject;
    const properties = parameters.properties as JsonObject;
    const message = properties.message as JsonObject;
    delete message.encrypted;
    message.description = "Message for the selected routed agent.";
    if (member.name === "spawn_agent") {
      const model = properties.model;
      if (!record(model)) return undefined;
      model.enum = models;
      model.description = "Required route slug from the listed models.";
      parameters.required = [
        ...new Set([...(Array.isArray(parameters.required) ? parameters.required : []), "model"]),
      ];
      member.description = `Identical to collaboration.spawn_agent: same parameters, same delegation rules. Use only for these models, which collaboration cannot reach: ${description}.`;
    } else {
      member.description = `Identical to collaboration.${String(member.name)}: same parameters, same delegation rules. Use only for agents on these models, which collaboration cannot reach: ${description}.${targets.length ? ` Known targets: ${targets.join(", ")}.` : ""}`;
    }
  }
  return [
    ...tools,
    {
      type: "namespace",
      name: "routed_agents",
      description: `Identical to collaboration tools: same parameters, same delegation rules. Use only for these models, which collaboration cannot reach: ${description}.${steering ? ` ${steering}` : ""}${targets.length ? ` Known targets: ${targets.join(", ")}.` : ""}`,
      tools: copies,
    },
  ] as JsonObject[];
}

function revisedAdditionalToolsId(id: unknown, tools: unknown[]): string {
  const bytes = createHash("sha1")
    .update(typeof id === "string" ? id : "")
    .update(JSON.stringify(tools))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `at_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Native ChatGPT wire adapter for an additive non-reserved plaintext namespace. */
export class NativeRoutedAgentsBridge {
  private readonly models: string[];
  private readonly description: string;
  private readonly steering: string;
  private readonly hint: string;
  private readonly scope: string;
  private readonly registry: RoutedAgentRegistry;
  private readonly callerPath: string | undefined;
  private offered = false;
  private offeredModel?: string;
  private completedId?: string;

  constructor(
    models: (string | RoutedAgentModel)[],
    scope: string,
    registry: RoutedAgentRegistry,
    callerPath?: string,
    instructions = "",
  ) {
    const entries = models.map((model) => (typeof model === "string" ? { slug: model } : model));
    this.models = [...new Set(entries.map((model) => model.slug))].sort();
    this.description = this.models
      .map((slug) => {
        const guidance = entries.find((model) => model.slug === slug)?.guidance?.trim();
        return guidance ? `${slug} (${guidance})` : slug;
      })
      .join(", ");
    this.steering = instructions.trim();
    this.hint = `When delegating to these models, use routed_agents instead of collaboration: ${this.description}. The two namespaces have identical parameters and delegation rules.${this.steering ? ` ${this.steering}` : ""}`;
    this.scope = scope;
    this.registry = registry;
    this.callerPath = callerPath;
  }

  request(payload: JsonObject, previous?: NativeRoutedAgentsBridge): JsonObject {
    if (this.models.length === 0) return payload;
    if (typeof payload.model === "string") this.offeredModel = payload.model;
    // A native WebSocket continuation may omit declarations from the completed
    // response it chains to. Only inherit an offer from that exact request.
    if (
      previous?.offered &&
      previous.completedId !== undefined &&
      payload.previous_response_id === previous.completedId &&
      previous.scope === this.scope &&
      previous.callerPath === this.callerPath &&
      this.offeredModel !== undefined &&
      previous.offeredModel === this.offeredModel &&
      (!Array.isArray(payload.tools) || payload.tools.length === 0)
    ) {
      this.offered = true;
    }
    const targets = this.registry.routedTargets(this.scope, this.models);
    let changed = false;
    let tools = payload.tools;
    if (Array.isArray(tools)) {
      const variant = variantTools(tools, this.models, targets, this.description, this.steering);
      if (variant !== undefined) {
        this.offered = true;
        tools = variant;
        changed = true;
      }
    }
    let input = payload.input;
    if (Array.isArray(input)) {
      input = input.map((raw) => {
        if (!record(raw)) return raw;
        if (raw.type === "additional_tools" && Array.isArray(raw.tools)) {
          const variant = variantTools(
            raw.tools,
            this.models,
            targets,
            this.description,
            this.steering,
          );
          if (variant !== undefined) {
            this.offered = true;
            changed = true;
            return {
              ...raw,
              tools: variant,
              id: revisedAdditionalToolsId(raw.id, variant),
            };
          }
        }
        if (
          raw.type === "function_call" &&
          raw.namespace === "collaboration" &&
          NAMES.has(String(raw.name)) &&
          Array.isArray(raw.encrypted_function_args) &&
          raw.encrypted_function_args.length === 0
        ) {
          const mapped: JsonObject = { ...raw, namespace: "routed_agents" };
          delete mapped.encrypted_function_args;
          try {
            this.observeCall(mapped);
          } catch (error) {
            if (!(error instanceof RoutedAgentsError)) throw error;
            // The empty marker also occurs on native calls in replayed history.
            // Only restore calls that still qualify for the routed namespace.
            return raw;
          }
          changed = true;
          return mapped;
        }
        if (raw.type === "function_call_output" && typeof raw.call_id === "string")
          this.registry.observeSpawnOutput(this.scope, raw.call_id, raw.output);
        return raw;
      });
    }
    if (!changed) return payload;
    if (!this.offered) return { ...payload, tools, input };
    const existingInstructions =
      typeof payload.instructions === "string" ? payload.instructions : "";
    const instructions = existingInstructions.includes(this.hint)
      ? existingInstructions
      : `${existingInstructions}${existingInstructions ? "\n\n" : ""}${this.hint}`;
    return { ...payload, tools, input, instructions };
  }

  event(data: string): string {
    if (!this.offered) return data;
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return data;
    }
    if (!record(value)) return data;
    if (
      (value.type === "response.output_item.added" || value.type === "response.output_item.done") &&
      record(value.item)
    ) {
      const mapped = this.codexItem(value.item, value.type === "response.output_item.done");
      return mapped === value.item ? data : JSON.stringify({ ...value, item: mapped });
    }
    if (value.type === "response.completed" && record(value.response)) {
      const mapped = this.response(value.response);
      return mapped === value.response ? data : JSON.stringify({ ...value, response: mapped });
    }
    return data;
  }

  response(value: unknown): unknown {
    if (!this.offered || !record(value) || !Array.isArray(value.output)) return value;
    const originalOutput = value.output;
    const output = originalOutput.map((item) => (record(item) ? this.codexItem(item, true) : item));
    if (typeof value.id === "string" && value.id.length > 0) this.completedId = value.id;
    return output.some((item, index) => item !== originalOutput[index])
      ? { ...value, output }
      : value;
  }

  private codexItem(item: JsonObject, complete: boolean): JsonObject {
    if (
      item.type !== "function_call" ||
      item.namespace !== "routed_agents" ||
      !NAMES.has(String(item.name))
    )
      return item;
    if (complete) this.observeCall(item);
    return { ...item, namespace: "collaboration", encrypted_function_args: [] };
  }

  private observeCall(item: JsonObject): void {
    let args: unknown;
    try {
      args = JSON.parse(String(item.arguments));
    } catch {
      throw new RoutedAgentsError(`routed_agents.${String(item.name)} has invalid arguments`);
    }
    if (!record(args) || typeof args.message !== "string")
      throw new RoutedAgentsError(
        `routed_agents.${String(item.name)} requires a plaintext message`,
      );
    if (item.name === "spawn_agent") {
      if (typeof args.model !== "string" || !this.models.includes(args.model))
        throw new RoutedAgentsError(`routed_agents.spawn_agent requires a configured routed model`);
      if (typeof args.task_name !== "string" || !args.task_name)
        throw new RoutedAgentsError(`routed_agents.spawn_agent requires task_name`);
      if (typeof item.call_id === "string")
        this.registry.rememberSpawn(this.scope, item.call_id, args.task_name, args.model);
    } else {
      if (
        typeof args.target !== "string" ||
        !this.models.includes(
          this.registry.targetModel(this.scope, args.target, this.callerPath) ?? "",
        )
      )
        throw new RoutedAgentsError(
          `routed_agents.${String(item.name)} target "${String(args.target)}" is not a known plaintext-class agent`,
        );
    }
  }
}

export function translateNativeRoutedAgentsStream(
  body: ReadableStream<Uint8Array>,
  bridge: NativeRoutedAgentsBridge,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = (async function* () {
    for await (const event of parseSseEvents(body)) {
      try {
        yield encoder.encode(`data: ${bridge.event(event)}\n\n`);
      } catch (error) {
        if (!(error instanceof RoutedAgentsError)) throw error;
        yield encoder.encode(`data: ${wrappedErrorEvent(422, error.message)}\n\n`);
        return;
      }
    }
  })();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined);
    },
  });
}
